// Outbound A2A: a Durable agent's model calls a2a_send, which starts a task on a real A2A agent behind a gateway path.
import { createServer } from "node:http";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createA2AServer } from "pi-durable-a2a";
import { a2aSendTool } from "pi-durable-a2a/send";
import { expect, test } from "vitest";
import { context, gate, listen, openHost, token } from "./support.ts";

test("a2a_send starts a task on the recipient through the gateway path and returns without waiting", async () => {
	// Recipient: a real A2A agent whose answer stays held, so returning proves the sender did not wait.
	const recipientModel = fauxProvider();
	const held = gate("Received");
	recipientModel.setResponses([held.response]);
	const recipient = await openHost(new MemoryStorage(), recipientModel);
	const a2a = createA2AServer(recipient.handler, { token });
	// A stand-in gateway, shaped like LiteLLM: it serves the agent's card at /a2a/<agent>/.well-known/agent-card.json with
	// its own URL, accepts JSON-RPC at /a2a/<agent>, checks the caller's gateway key and forwards with the listener token.
	const seenKeys: string[] = [];
	const gateway = createServer(async (req, res) => {
		seenKeys.push(String(req.headers.authorization));
		const listener = `http://127.0.0.1:${recipientPort}`;
		if (req.url?.endsWith("/.well-known/agent-card.json")) {
			// Wire JSON from the recipient: rewrite only the interface URL, as LiteLLM does.
			const card = (await (
				await fetch(`${listener}/.well-known/agent-card.json`, { headers: { authorization: `Bearer ${token}` } })
			).json()) as { supportedInterfaces: { url: string }[] };
			card.supportedInterfaces = card.supportedInterfaces.map((entry: { url: string }) => ({
				...entry,
				url: `${gatewayBase}/a2a/stakeholder`,
			}));
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(card));
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const forwarded = await fetch(`${listener}/a2a`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"a2a-version": String(req.headers["a2a-version"] ?? "1.0"),
				authorization: `Bearer ${token}`,
			},
			body: Buffer.concat(chunks),
		});
		res.writeHead(forwarded.status, { "content-type": "application/json" }).end(await forwarded.text());
	});
	const recipientPort = await listen(a2a);
	const gatewayBase = `http://127.0.0.1:${await listen(gateway)}`;

	// Sender: a Durable agent with the tool; its scripted model sends one report, then finishes.
	const senderModel = fauxProvider();
	senderModel.setResponses([
		fauxAssistantMessage(
			fauxToolCall("a2a_send", { agent: "stakeholder", message: "Decision: keep all options open" }),
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("Reported"),
	]);
	const models = createModels();
	models.setProvider(senderModel.provider);
	const registry = createRegistry();
	registry.install({
		name: "send",
		tools: [a2aSendTool({ gatewayUrl: gatewayBase, gatewayKey: () => "gateway-key", recipients: ["stakeholder"] })],
	});
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	try {
		const model = senderModel.getModel();
		const conversation = await harness.root(context, {
			agent: { model: { provider: model.provider, modelId: model.id } },
		});
		harness.resume();
		const submission = await conversation.submit({ type: "input", content: "Report your decision" }, context);
		await submission.wait(context);
		const transcript = JSON.stringify(await conversation.entries({}, 50, undefined, context));
		expect(transcript).toContain('"agent":"stakeholder"');
		expect(transcript).toMatch(/TASK_STATE_(SUBMITTED|WORKING)/);
		expect(seenKeys).toContain("Bearer gateway-key");
		await held.started;
	} finally {
		held.release();
		await harness.close(context);
		await recipient.close();
		a2a.close();
		gateway.close();
	}
});

test("a2a_send refuses recipients outside its allowed list before contacting the gateway", async () => {
	const tool = a2aSendTool({
		gatewayUrl: "http://127.0.0.1:1",
		gatewayKey: () => "unused",
		recipients: ["stakeholder"],
	});
	// biome-ignore lint/suspicious/noExplicitAny: the refusal happens before the execution API is used
	await expect(tool.execute({ agent: "someone-else", message: "hi" }, {} as any, context)).rejects.toThrow(
		"Not an allowed recipient",
	);
});
