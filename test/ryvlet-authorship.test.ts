// Ryvlet authorship: Pi's edits are reported to `ryvlet-git`, and its commands carry the model that runs them.
import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { replacedParts, reportCommand } from "../src/server/extensions/ryvlet-authorship.ts";

const binDir = join(root, "authorship-bin");
const log = join(root, "authorship-calls.log");
const work = join(root, "authorship-work");
const path = process.env.PATH;

const route: FauxResponseStep = (request) => {
    const { role, text: written } = lastText(request as never);
    const text = written.replace(/^\[from: [^\]]+\] /, "");

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const { tool, ...args } = JSON.parse(text.slice("call ".length)) as { tool: string };

    return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
};

let app: App;

before(async () => {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    // Stands in for `ryvlet-git`: one line per call, with its arguments and what it read on stdin.
    writeFileSync(
        join(binDir, "ryvlet-git"),
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }) + "\\n");
`,
    );
    chmodSync(join(binDir, "ryvlet-git"), 0o755);
    process.env.PATH = `${binDir}${delimiter}${path}`;
    app = await openApp(scriptedModel(route), join(root, "authorship-data"));
    // The module is off until the owner turns it on.
    await app.setExtensionEnabled(owner(app), "ryvlet-authorship.ts", true);
});

after(async () => {
    await app?.close();
    process.env.PATH = path;
    cleanUp();
});

test("the parts of an edit are read from the arguments as the model wrote them", () => {
    const one = [{ old: "a", new: "b" }];

    assert.deepEqual(
        replacedParts({ edits: [{ oldText: "a", newText: "b" }, { oldText: "c" }] }),
        one,
    );
    assert.deepEqual(replacedParts({ edits: '[{"oldText":"a","newText":"b"}]' }), one);
    assert.deepEqual(replacedParts({ edits: { oldText: "a", newText: "b" } }), one);
    assert.deepEqual(replacedParts({ oldText: "a", newText: "b" }), one);
    assert.deepEqual(
        replacedParts({ edits: [{ oldText: "a", newText: "b" }], oldText: "c", newText: "d" }),
        [...one, { old: "c", new: "d" }],
    );
    assert.deepEqual(replacedParts({ edits: "not json" }), []);
    // Nothing to report is no command, and a report that no command can take is none; a quote in a name cannot end
    // its word, and `~/` is still the home folder.
    assert.equal(reportCommand("a", "m", "r", { edits: [] }), undefined);
    const noise = randomBytes(200_000).toString("hex");

    assert.equal(reportCommand("a", "m", "r", { before: null, after: noise }), undefined);
    assert.ok(reportCommand("a", "m", "r", { before: "x\n".repeat(500_000), after: "y" }));
    assert.match(reportCommand("it's", "m", "r", { edits: one })!, /--path 'it'\\''s'; true$/);
    assert.match(
        reportCommand("~/a b", "m", "r", { edits: one })!,
        /--run 'r' --path "\$HOME"\/'a b'; true$/,
    );
});

test("an edit and a write are reported with the session's model, and commands carry it", async () => {
    const id = await newSession(app, work);
    const file = join(work, "lib.rs");

    await say(
        app,
        id,
        `call ${JSON.stringify({ tool: "write", path: file, content: "fn one() {}\nfn two() {}\n" })}`,
    );
    await say(
        app,
        id,
        `call ${JSON.stringify({ tool: "edit", path: file, edits: [{ oldText: "fn two() {}", newText: "fn two() { it's() }" }] })}`,
    );
    assert.equal(readFileSync(file, "utf8"), "fn one() {}\nfn two() { it's() }\n");

    const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    const args = ["edit", "--tool", "pi-pocket", "--model", "faux/faux-1", "--run", String(id)];

    assert.deepEqual(
        calls.map((call) => [call.args, JSON.parse(call.stdin)]),
        [
            [[...args, "--path", file], { before: null, after: "fn one() {}\nfn two() {}\n" }],
            [
                [...args, "--path", file],
                { edits: [{ old: "fn two() {}", new: "fn two() { it's() }" }] },
            ],
        ],
    );

    // A file that was there: with the text that the write took away.
    await say(
        app,
        id,
        `call ${JSON.stringify({ tool: "write", path: "lib.rs", content: "fn three() {}\n" })}`,
    );
    const last = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!) as {
        args: string[];
        stdin: string;
    };

    assert.deepEqual(last.args.slice(-1), ["lib.rs"]);
    assert.deepEqual(JSON.parse(last.stdin), {
        before: "fn one() {}\nfn two() { it's() }\n",
        after: "fn three() {}\n",
    });

    // A failed edit reports nothing, and its error reaches the model as it would without the report.
    await say(
        app,
        id,
        `call ${JSON.stringify({ tool: "edit", path: file, edits: [{ oldText: "absent", newText: "x" }] })}`,
    );
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 3);

    await say(
        app,
        id,
        `call ${JSON.stringify({ tool: "bash", command: 'echo "model=$POCKET_MODEL call=${POCKET_TOOL_CALL_ID:+set}"' })}`,
    );
    assert.match((await modelTexts(app, id)).join("\n"), /model=faux\/faux-1 call=set/);
    assert.ok(existsSync(file));
});
