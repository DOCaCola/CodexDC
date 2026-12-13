import prompts from "prompts";

interface SelectRenderState {
  cursor: number;
  done?: boolean;
  choices: { title: string }[];
}

async function selectInLaunchConsole(message: string, labels: string[]): Promise<number | undefined> {
  const output = process.stdout;
  if (!process.stdin.isTTY || !output.isTTY) return;
  const width = Math.max(...labels.map(label => label.length));
  output.write("\n");
  try {
    const { selection } = await prompts({
      type: "select", name: "selection", message,
      choices: labels.map((title, value) => ({ title, value })),
      onRender(this: SelectRenderState, color) {
        for (const [index, label] of labels.entries()) {
          const row = ` ${label.padEnd(width)} `;
          this.choices[index]!.title = this.done ? label : index === this.cursor ? color.bgCyan().black(row) : row;
        }
      },
    });
    return selection;
  } finally {
    output.write("\n");
  }
}

export async function confirmInLaunchConsole(message: string, proceed: string, cancel: string): Promise<boolean> {
  return (await selectInLaunchConsole(message, [proceed, cancel])) === 0;
}

export async function waitInLaunchConsole(message: string): Promise<void> {
  await selectInLaunchConsole(message, ["Continue"]);
}
