// Outbound A2A: a tool that lets a Durable agent message another agent through a gateway, such as LiteLLM.
import { randomUUID } from "node:crypto";
import { SendMessageRequest, TaskState } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

/** The gateway that routes `/a2a/<agent>/` to registered agents, and how to read the caller's gateway key. */
export type A2ASendOptions = {
	readonly gatewayUrl: string;
	/** Read at each send so the key stays out of the conversation and can rotate. */
	readonly gatewayKey: () => string | Promise<string>;
	/** Restrict recipients; omitted: any agent the gateway routes. */
	readonly recipients?: readonly string[];
	readonly name?: string;
	readonly description?: string;
	/**
	 * Called once per send attempt with its outcome, for the host's own records (a log, a copy of each message). Its
	 * errors are ignored: a failing observer must not turn a delivered message into an error the model would retry.
	 */
	readonly observe?: (outcome: A2ASendOutcome) => void;
};

/** What one send attempt did: the recipient's task (or a direct message reply), or why it failed. */
export type A2ASendOutcome =
	| {
			readonly kind: "sent";
			readonly agent: string;
			readonly message: string;
			readonly taskId?: string;
			readonly state: string;
	  }
	| { readonly kind: "failed"; readonly agent: string; readonly message: string; readonly error: string };

/**
 * A model-callable tool that starts a task on another agent and returns without waiting for its answer. The recipient
 * keeps the task; the result reports its ID and state. No automatic retry: a refused or failed send is the tool's error.
 */
export function a2aSendTool(options: A2ASendOptions) {
	const connect = gatewayClient(options);
	return defineTool({
		name: options.name ?? "a2a_send",
		description:
			options.description ??
			"Send a text message to another agent through the A2A gateway without waiting for its answer. Returns the recipient's task ID and state.",
		parameters: obj({ agent: str(), message: str() }),
		// A rerun after a crash could deliver the message twice.
		replay: "unsafe",
		async execute({ agent, message }) {
			if (!agent.trim() || !message.trim()) throw new Error("Agent and message are required");
			if (options.recipients && !options.recipients.includes(agent))
				throw new Error(`Not an allowed recipient: ${agent}`);
			const observe = (outcome: A2ASendOutcome) => {
				try {
					options.observe?.(outcome);
				} catch {
					// See A2ASendOptions.observe.
				}
			};
			try {
				const reply = await send(agent, message);
				observe({ kind: "sent", agent, message, ...reply });
				return { output: [{ type: "text", text: JSON.stringify({ agent, ...reply }) }] };
			} catch (error) {
				observe({ kind: "failed", agent, message, error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},
	});

	async function send(agent: string, message: string): Promise<{ taskId?: string; state: string }> {
		const client = await connect(agent);
		const result = await client.sendMessage(
			SendMessageRequest.fromJSON({
				message: { role: "ROLE_USER", messageId: randomUUID(), parts: [{ text: message }] },
				configuration: { returnImmediately: true },
			}),
		);
		// A recipient may answer with a task (usual) or, for a quick reply, a message.
		return "id" in result
			? { taskId: result.id, state: TaskState[result.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED] }
			: { state: "MESSAGE" };
	}
}

/** Options for `a2aTaskTool`: the same gateway, key and recipients as `a2aSendTool`. */
export type A2ATaskOptions = Pick<A2ASendOptions, "gatewayUrl" | "gatewayKey" | "recipients" | "name" | "description">;

/**
 * A model-callable tool that reads a task this agent started on another agent: its state and, once it settled, the
 * recipient's answer. It reads and changes nothing on this agent, so it is safe to rerun after a crash.
 */
export function a2aTaskTool(options: A2ATaskOptions) {
	const connect = gatewayClient(options);
	return defineTool({
		name: options.name ?? "a2a_task",
		description:
			options.description ??
			"Check a task you started on another agent with a2a_send: its state and, once settled, the agent's answer.",
		parameters: obj({ agent: str(), taskId: str() }),
		replay: "safe",
		async execute({ agent, taskId }) {
			if (!agent.trim() || !taskId.trim()) throw new Error("Agent and task ID are required");
			if (options.recipients && !options.recipients.includes(agent))
				throw new Error(`Not an allowed recipient: ${agent}`);
			const task = await (await connect(agent)).getTask({ tenant: "", id: taskId, historyLength: undefined });
			const answer = task.status?.message?.parts
				.map((part) => (part.content?.$case === "text" ? part.content.value : ""))
				.join("");
			const view = {
				agent,
				taskId,
				state: TaskState[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED],
				...(answer ? { answer } : {}),
			};
			return { output: [{ type: "text", text: JSON.stringify(view) }] };
		},
	});
}

/** An A2A client for `agent` behind the gateway, sending the caller's gateway key and never following redirects. */
function gatewayClient(options: Pick<A2ASendOptions, "gatewayUrl" | "gatewayKey">) {
	const base = new URL(options.gatewayUrl);
	if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
		throw new Error("Expected an HTTP gateway URL without credentials");
	}
	return async (agent: string) => {
		const key = (await options.gatewayKey()).trim();
		const fetchImpl: typeof fetch = (input, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", `Bearer ${key}`);
			// The gateway key must not follow a redirect elsewhere.
			return fetch(input, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
		};
		return new ClientFactory({
			transports: [new JsonRpcTransportFactory({ fetchImpl })],
			cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
		}).createFromUrl(new URL(`/a2a/${encodeURIComponent(agent)}/`, base).href);
	};
}
