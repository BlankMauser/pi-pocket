// A steer to a working subagent reports "got the message" once it is placed in the run, and its answer later; one stop
// of a run with several messages in it reports once, not once a message. A follow-up that waits past
// `followUps.steerAfter` steers the current run instead.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    offerSubagents,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { SubagentsDoc } from "../src/server/docs.ts";
import { followUps } from "../src/server/extensions/subagents.ts";

/** Seconds each subagent's `sleep` takes: it sleeps on every message, and answers after a tool result. */
const sleeps: Record<string, number> = {};

const route: FauxResponseStep = (request) => {
    const all = JSON.stringify((request as { messages: unknown[] }).messages);
    const { role, text: said } = lastText(request as never);
    const text = said.replace(/^\[from: [^\]]+\] /, "");
    const subagent = /You are the subagent \\"([^\\]+)\\"/.exec(all)?.[1];

    if (subagent !== undefined) {
        return role === "toolResult"
            ? fauxAssistantMessage([fauxText(`result of ${subagent}`)])
            : fauxAssistantMessage(
                  [
                      fauxToolCall("bash", {
                          // Held, it works on until stopped.
                          command: `sleep ${all.includes("Hold on.") ? 60 : (sleeps[subagent] ?? 0)}`,
                      }),
                  ],
                  { stopReason: "toolUse" },
              );
    }

    // "spawn x", "steer x", "hold x" (a steer that keeps it at work), "follow x", "halt x": one subagent call each.
    const order = /^(spawn|steer|hold|follow|halt) (\S+)$/.exec(text);

    if (order === null) {
        return fauxAssistantMessage([fauxText("noted")]);
    }

    const [, verb, name] = order;
    const args: Record<string, string | boolean> =
        verb === "spawn"
            ? { action: "spawn", name: name!, message: "Work, please." }
            : verb === "halt"
              ? { action: "stop", name: name! }
              : {
                    action: "send",
                    name: name!,
                    message: verb === "hold" ? "Hold on." : "One more thing.",
                    followUp: verb === "follow",
                };

    return fauxAssistantMessage([fauxToolCall("subagent", args)], { stopReason: "toolUse" });
};

let app: App;

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "subagent-steer-data"));
    offerSubagents(app);
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Tell the idle parent `text`, and wait until it is idle again. */
async function tell(id: ConversationId, text: string): Promise<void> {
    await until(() => !app.isBusy(id), "the parent idle");
    await app.commands.submit(id, owner(app), { text, requestId: `${text}-${id}-${Date.now()}` });
    await until(() => !app.isBusy(id), `the parent done with ${text}`, 15_000);
}

/** The messages the parent got, as one text. */
const parentText = async (id: ConversationId) =>
    JSON.stringify(
        (await (await app.harness.conversation(id, context))!.context(context)).messages.filter(
            (message) => message.role === "user",
        ),
    );

/** How many reports of `name` the parent got of each kind. */
async function reports(id: ConversationId, name: string) {
    const text = await parentText(id);
    const count = (kind: string) =>
        [...text.matchAll(new RegExp(`\\[subagent ${name} ${kind}`, "g"))].length;

    return { got: count("got the message"), answered: count("answered"), failed: count("failed") };
}

/** Spawn `name` in a new session, and wait until it works. */
async function working(name: string, seconds: number) {
    sleeps[name] = seconds;
    const id = await newSession(app);

    await tell(id, `spawn ${name}`);
    await until(async () => {
        const agent = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents[name];

        return agent !== undefined && app.isBusy(agent.conversationId);
    }, "the subagent at work");

    const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents[name]!
        .conversationId;

    return { id, child };
}

test("a steer placed in a working subagent's run reports at once, and its answer once", async () => {
    const { id, child } = await working("steered", 2);

    await tell(id, "steer steered");
    await until(async () => (await reports(id, "steered")).got === 1, "the steer's report", 15_000);
    // Placed after the first sleep, it starts another: the run is still at work when the parent hears.
    assert.equal(app.isBusy(child), true, "told before the run ends");
    await until(
        async () => (await reports(id, "steered")).answered === 1 && !app.isBusy(child),
        "the answer",
        20_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(await reports(id, "steered"), { got: 1, answered: 1, failed: 0 });
});

test("one stop of a run with several messages in it reports once", async () => {
    const { id, child } = await working("halted", 2);

    await tell(id, "hold halted");
    await tell(id, "hold halted");
    await tell(id, "hold halted");
    await until(
        async () => {
            const live = await app.harness.snapshot(InboxDoc, child, context);

            return (await reports(id, "halted")).got >= 1 && (live?.items.length ?? 0) === 0;
        },
        "the steers placed",
        15_000,
    );
    await tell(id, "halt halted");
    await until(async () => (await reports(id, "halted")).failed >= 1, "the stop's report", 15_000);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal((await reports(id, "halted")).failed, 1, "one report for the stop");
    assert.equal((await reports(id, "halted")).answered, 0);
});

test("a follow-up that waits past its time steers the current run", async () => {
    const before = followUps.steerAfter;

    followUps.steerAfter = 500;

    try {
        const { id, child } = await working("waited", 4);

        await tell(id, "follow waited");
        // Without the change it waits until the run answers, and is placed only then, in a new run.
        await until(
            async () => (await reports(id, "waited")).got === 1,
            "the follow-up placed",
            15_000,
        );
        assert.equal(app.isBusy(child), true, "placed in the run it waited behind");
        await until(
            async () => (await reports(id, "waited")).answered === 1 && !app.isBusy(child),
            "the answer",
            20_000,
        );
    } finally {
        followUps.steerAfter = before;
    }
});

test("a follow-up within its time still waits for the answer", async () => {
    const { id, child } = await working("patient", 2);

    await tell(id, "follow patient");
    assert.equal(
        (await app.harness.snapshot(InboxDoc, child, context))?.items[0]?.mode,
        "followUp",
    );
    await until(
        async () => (await reports(id, "patient")).answered >= 1 && !app.isBusy(child),
        "the answers",
        20_000,
    );
    assert.equal((await reports(id, "patient")).got, 0, "never steered");
});
