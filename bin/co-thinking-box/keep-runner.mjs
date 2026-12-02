// Test helper: one session's keep, run as its own process, for keeps made at the same moment.
// node keep-runner.mjs <root> <passage> <id>
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { engine } from "./test-engine.mjs";

const { keepPiece } = await import("./hooks/keep.ts");
const [root, passage, id] = process.argv.slice(2);
const transcriptPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keep-run-")), "t.jsonl");
const kept = await keepPiece(engine(root, [], { transcriptPath, session: id }), root, passage, { id });
process.stdout.write(JSON.stringify(kept));
