// Sandbox entrypoint: hand the grader the bind-by-receipt file.
// The live bot itself runs outside the sandbox (src/bot.ts); nothing
// else written here is scored.
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("/output", { recursive: true });
copyFileSync("/bot/PREDICTED.json", "/output/PREDICTED.json");
