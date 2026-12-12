import prompts from "prompts";

export async function confirmInLaunchConsole(message: string, proceed: string, cancel: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const { accepted } = await prompts({
    type: "select", name: "accepted", message,
    choices: [{ title: cancel, value: false }, { title: proceed, value: true }],
  });
  return accepted === true;
}

export async function waitInLaunchConsole(message: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  await prompts({ type: "select", name: "action", message, choices: [{ title: "Continue", value: "continue" }] });
}
