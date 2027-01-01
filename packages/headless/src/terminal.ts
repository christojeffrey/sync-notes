import { createInterface } from "node:readline";
import { createInterface as createPromiseInterface } from "node:readline/promises";
import { CommandError } from "./command-error";

export const LABEL_WIDTH = 24;
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const ESCAPE = "\u001b";
const INTERRUPTED_EXIT_CODE = 130;

/** Asks the person, or reads one answer from each line when a script gives the input. */
export class Terminal {
  private scriptLines: AsyncIterator<string> | null = null;

  async ask(label: string): Promise<string> {
    const prompt = `${label}: `.padEnd(LABEL_WIDTH);
    if (!process.stdin.isTTY) {
      return this.readScriptLine(prompt);
    }
    const lineReader = createPromiseInterface({ input: process.stdin, output: process.stdout });
    lineReader.on("SIGINT", stopAtOnce);
    const closed = new Promise<never>((_resolve, reject) => lineReader.on("close", () => reject(makeNoAnswerError())));
    try {
      const answer = await Promise.race([lineReader.question(prompt), closed]);
      return answer.trim();
    } finally {
      lineReader.close();
    }
  }

  /** Asks until the answer is not empty. */
  async askPassword(label: string): Promise<string> {
    let password = "";
    while (password === "") {
      password = await this.readPassword(label);
    }
    return password;
  }

  async confirm(question: string): Promise<boolean> {
    const answer = await this.ask(`${question} (y/N)`);
    return ["y", "yes"].includes(answer.toLowerCase());
  }

  print(text = ""): void {
    console.log(text);
  }

  /** Shows a dot for each character. */
  private async readPassword(label: string): Promise<string> {
    const prompt = `${label}: `.padEnd(LABEL_WIDTH);
    if (!process.stdin.isTTY) {
      return this.readScriptLine(prompt);
    }
    process.stdout.write(prompt);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    try {
      return await new Promise((resolve, reject) => {
        let password = "";
        const readKeys = (keys: Buffer | string) => {
          if (keys.toString().startsWith(ESCAPE)) {
            // An arrow key arrives as several characters.
            return;
          }
          for (const key of keys.toString()) {
            if (key === CTRL_C) {
              process.stdin.setRawMode(false);
              stopAtOnce();
            }
            if (key === "\r" || key === "\n" || key === CTRL_D) {
              process.stdin.off("data", readKeys);
              if (key === CTRL_D) {
                reject(makeNoAnswerError());
              }
              resolve(password.trim());
              return;
            }
            if (key === "\u007f" || key === "\b") {
              process.stdout.write(password === "" ? "" : "\b \b");
              password = [...password].slice(0, -1).join("");
            } else if (key >= " ") {
              process.stdout.write("•");
              password += key;
            }
          }
        };
        process.stdin.on("data", readKeys);
      });
    } finally {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    }
  }

  private async readScriptLine(prompt: string): Promise<string> {
    this.scriptLines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const { value, done } = await this.scriptLines.next();
    if (done) {
      throw makeNoAnswerError();
    }
    console.log(prompt.trim());
    return value.trim();
  }
}

function makeNoAnswerError(): CommandError {
  return new CommandError("Stopped, because an answer is missing. Nothing changed.");
}

function stopAtOnce(): never {
  console.log("\nStopped. Nothing changed.");
  process.exit(INTERRUPTED_EXIT_CODE);
}
