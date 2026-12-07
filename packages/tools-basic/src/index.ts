import type { ToolDefinition } from "@retinuum/loop";
import { bash } from "./bash.ts";
import { edit } from "./edit.ts";
import { read } from "./read.ts";
import { write } from "./write.ts";

export { bash, edit, read, write };

export function basicTools(): ToolDefinition[] {
  return [read, write, edit, bash];
}
