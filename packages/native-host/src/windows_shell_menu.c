#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <stdio.h>
#include <stdlib.h>

/*
 * Shows the Explorer context menu for one file or folder and runs the chosen
 * command. Usage: codexdc-shell-menu.exe <screen-x> <screen-y> <path>
 * The coordinates are physical screen pixels. Shell extensions run in this
 * helper so a failing extension cannot affect the desktop process.
 */

#define FIRST_COMMAND 1
#define LAST_COMMAND 0x7FFF
#define WORK_FINISHED (WM_APP + 1)
/* Some commands (Properties) create their window after InvokeCommand returns
 * without holding the process reference, so exit only after a quiet period. */
#define QUIET_PERIOD_MS 2000

static IContextMenu2 *menu2;
static IContextMenu3 *menu3;

/* Shell extensions that continue work on another thread hold this reference
 * (SHGetInstanceExplorer / GetProcessReference) so the helper stays alive. */
typedef struct ProcessReference {
  IUnknownVtbl *lpVtbl;
  LONG references;
  DWORD thread;
} ProcessReference;

static HRESULT STDMETHODCALLTYPE reference_query_interface(IUnknown *self, REFIID iid, void **result) {
  if (!IsEqualIID(iid, &IID_IUnknown)) {
    *result = NULL;
    return E_NOINTERFACE;
  }
  *result = self;
  IUnknown_AddRef(self);
  return S_OK;
}

static ULONG STDMETHODCALLTYPE reference_add_ref(IUnknown *self) {
  return (ULONG)InterlockedIncrement(&((ProcessReference *)self)->references);
}

static ULONG STDMETHODCALLTYPE reference_release(IUnknown *self) {
  ProcessReference *reference = (ProcessReference *)self;
  LONG remaining = InterlockedDecrement(&reference->references);
  if (remaining == 0) PostThreadMessageW(reference->thread, WORK_FINISHED, 0, 0);
  return (ULONG)remaining;
}

static IUnknownVtbl reference_vtbl = { reference_query_interface, reference_add_ref, reference_release };

/* shcore.dll exports this by name, but the SDK import libraries omit it. */
static void set_process_reference(IUnknown *reference) {
  typedef void (WINAPI *SetProcessReferenceFn)(IUnknown *);
  HMODULE shcore = LoadLibraryExW(L"shcore.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
  SetProcessReferenceFn set = (SetProcessReferenceFn)GetProcAddress(shcore, "SetProcessReference");
  set(reference);
}

static LRESULT CALLBACK owner_window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_INITMENUPOPUP:
    case WM_DRAWITEM:
    case WM_MEASUREITEM:
    case WM_MENUCHAR:
      if (menu3) {
        LRESULT result;
        if (SUCCEEDED(IContextMenu3_HandleMenuMsg2(menu3, message, wparam, lparam, &result))) return result;
      } else if (menu2) {
        if (SUCCEEDED(IContextMenu2_HandleMenuMsg(menu2, message, wparam, lparam))) return 0;
      }
      break;
  }
  return DefWindowProcW(window, message, wparam, lparam);
}

static HWND create_owner_window(POINT point) {
  WNDCLASSEXW window_class = { sizeof(window_class) };
  window_class.lpfnWndProc = owner_window_proc;
  window_class.hInstance = GetModuleHandleW(NULL);
  window_class.lpszClassName = L"CodexDCShellMenuOwner";
  RegisterClassExW(&window_class);
  return CreateWindowExW(WS_EX_TOOLWINDOW, window_class.lpszClassName, L"", WS_POPUP,
    point.x, point.y, 1, 1, NULL, NULL, window_class.hInstance, NULL);
}

/* Explorer draws its menus dark when apps use the dark theme. The uxtheme
 * export has no name, so it is resolved by ordinal on builds that have it. */
static void follow_system_menu_theme(void) {
  typedef LONG (WINAPI *RtlGetVersionFn)(OSVERSIONINFOW *);
  typedef int (WINAPI *SetPreferredAppModeFn)(int);
  typedef void (WINAPI *FlushMenuThemesFn)(void);
  OSVERSIONINFOW version = { sizeof(version) };
  RtlGetVersionFn get_version = (RtlGetVersionFn)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion");
  get_version(&version);
  if (version.dwBuildNumber < 18362) return;
  HMODULE uxtheme = LoadLibraryExW(L"uxtheme.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
  SetPreferredAppModeFn set_preferred_app_mode = (SetPreferredAppModeFn)GetProcAddress(uxtheme, MAKEINTRESOURCEA(135));
  FlushMenuThemesFn flush_menu_themes = (FlushMenuThemesFn)GetProcAddress(uxtheme, MAKEINTRESOURCEA(136));
  set_preferred_app_mode(1 /* AllowDark: follow the system app theme */);
  flush_menu_themes();
}

typedef struct VisibleWindowSearch {
  HWND owner;
  BOOL found;
} VisibleWindowSearch;

static BOOL CALLBACK find_visible_window(HWND window, LPARAM lparam) {
  VisibleWindowSearch *search = (VisibleWindowSearch *)lparam;
  DWORD process;
  GetWindowThreadProcessId(window, &process);
  search->found = window != search->owner && process == GetCurrentProcessId() && IsWindowVisible(window);
  return !search->found;
}

static BOOL has_visible_window(HWND owner) {
  VisibleWindowSearch search = { owner, FALSE };
  EnumWindows(find_visible_window, (LPARAM)&search);
  return search.found;
}

/* Commands keep showing UI or working after InvokeCommand returns. Keep
 * pumping messages until no work holds the process and no window is shown. */
static void wait_for_command_work(ProcessReference *reference, HWND owner) {
  MSG message;
  DWORD quiet_since = GetTickCount();
  for (;;) {
    while (PeekMessageW(&message, NULL, 0, 0, PM_REMOVE)) {
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    if (reference->references > 0 || has_visible_window(owner)) {
      quiet_since = GetTickCount();
    } else if (GetTickCount() - quiet_since >= QUIET_PERIOD_MS) {
      return;
    }
    MsgWaitForMultipleObjects(0, NULL, FALSE, 100, QS_ALLINPUT);
  }
}

static HRESULT invoke_command(IContextMenu *menu, HWND owner, UINT command, POINT point) {
  CMINVOKECOMMANDINFOEX info = { sizeof(info) };
  info.fMask = CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE;
  if (GetKeyState(VK_CONTROL) < 0) info.fMask |= CMIC_MASK_CONTROL_DOWN;
  if (GetKeyState(VK_SHIFT) < 0) info.fMask |= CMIC_MASK_SHIFT_DOWN;
  info.hwnd = owner;
  info.lpVerb = MAKEINTRESOURCEA(command - FIRST_COMMAND);
  info.lpVerbW = MAKEINTRESOURCEW(command - FIRST_COMMAND);
  info.nShow = SW_SHOWNORMAL;
  info.ptInvoke = point;
  return IContextMenu_InvokeCommand(menu, (CMINVOKECOMMANDINFO *)&info);
}

static HRESULT show_context_menu(const wchar_t *path, POINT point, HWND owner, BOOL *invoked) {
  PIDLIST_ABSOLUTE item = NULL;
  IShellFolder *parent = NULL;
  PCUITEMID_CHILD child = NULL;
  IContextMenu *menu = NULL;
  HMENU popup = NULL;

  HRESULT result = SHParseDisplayName(path, NULL, &item, 0, NULL);
  if (SUCCEEDED(result)) result = SHBindToParent(item, &IID_IShellFolder, (void **)&parent, &child);
  if (SUCCEEDED(result)) {
    result = IShellFolder_GetUIObjectOf(parent, owner, 1, &child, &IID_IContextMenu, NULL, (void **)&menu);
  }
  if (SUCCEEDED(result)) {
    popup = CreatePopupMenu();
    UINT flags = CMF_NORMAL;
    if (GetKeyState(VK_SHIFT) < 0) flags |= CMF_EXTENDEDVERBS;
    result = IContextMenu_QueryContextMenu(menu, popup, 0, FIRST_COMMAND, LAST_COMMAND, flags);
  }
  if (SUCCEEDED(result)) {
    if (FAILED(IContextMenu_QueryInterface(menu, &IID_IContextMenu3, (void **)&menu3))) {
      IContextMenu_QueryInterface(menu, &IID_IContextMenu2, (void **)&menu2);
    }
    SetForegroundWindow(owner);
    UINT command = (UINT)TrackPopupMenuEx(popup, TPM_RETURNCMD | TPM_RIGHTBUTTON, point.x, point.y, owner, NULL);
    PostMessageW(owner, WM_NULL, 0, 0);
    *invoked = command != 0;
    if (*invoked) result = invoke_command(menu, owner, command, point);
  }

  if (menu3) IContextMenu3_Release(menu3);
  if (menu2) IContextMenu2_Release(menu2);
  menu3 = NULL;
  menu2 = NULL;
  if (popup) DestroyMenu(popup);
  if (menu) IContextMenu_Release(menu);
  if (parent) IShellFolder_Release(parent);
  CoTaskMemFree(item);
  return result;
}

int wmain(int argc, wchar_t **argv) {
  if (argc != 4) {
    fwprintf(stderr, L"usage: codexdc-shell-menu.exe <screen-x> <screen-y> <path>\n");
    return 2;
  }
  POINT point = { _wtoi(argv[1]), _wtoi(argv[2]) };

  HRESULT result = OleInitialize(NULL);
  if (FAILED(result)) {
    fwprintf(stderr, L"OleInitialize failed (HRESULT 0x%08lX)\n", (unsigned long)result);
    return 1;
  }
  follow_system_menu_theme();
  ProcessReference reference = { &reference_vtbl, 1, GetCurrentThreadId() };
  set_process_reference((IUnknown *)&reference);
  HWND owner = create_owner_window(point);

  BOOL invoked = FALSE;
  result = show_context_menu(argv[3], point, owner, &invoked);

  IUnknown_Release((IUnknown *)&reference);
  if (invoked) wait_for_command_work(&reference, owner);
  set_process_reference(NULL);
  DestroyWindow(owner);
  /* Copy and Cut put a data object owned by this process on the clipboard. */
  OleFlushClipboard();
  OleUninitialize();

  if (FAILED(result)) {
    fwprintf(stderr, L"Context menu for %ls failed (HRESULT 0x%08lX)\n", argv[3], (unsigned long)result);
    return 1;
  }
  return 0;
}
