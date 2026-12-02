// Discord gateway: one bot per agent. Only the owner, only in the configured guild.
// Inbound: a mention / reply / message in the agent's channel becomes a durable input (requestId = message id).
// Outbound: each agent's conversation is watched; final answers, delegations and failures are posted to the
// channel stored in the conversation's Route document.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type EntryRecord, InboxDoc, LiveDoc, type LiveState } from "@earendil-works/pi-durable";
import { Client, Events, GatewayIntentBits, type Message, type SendableChannels } from "discord.js";
import { type AgentName, config } from "./config.ts";
import { SEND_FILE_TOOL, type SendFileDetails } from "./extensions/files.ts";
import { freshContextIfIdle } from "./context.ts";
import { TURN_LIMIT_SUMMARY } from "./extensions/budget.ts";
import { Route, Epoch, holdAgent, resumeAgent } from "./extensions/team.ts";
import { scratchDirOf } from "./scratch.ts";
import type { Team } from "./team.ts";

const context = BACKGROUND_CONTEXT;
const MAX_MESSAGE = 1900;

// ─── Cursor file: what was already posted / seen, so restarts neither repeat nor miss ───

type Cursors = { posted: Record<string, number>; seen: Record<string, string> };

class CursorFile {
	#path: string;
	#data: Cursors;
	#timer: NodeJS.Timeout | undefined;
	constructor(path: string) {
		this.#path = path;
		this.#data = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Cursors) : { posted: {}, seen: {} };
	}
	get data(): Cursors {
		return this.#data;
	}
	save(): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.flush(), 500);
	}
	flush(): void {
		clearTimeout(this.#timer);
		writeFileSync(this.#path, JSON.stringify(this.#data, null, "\t"));
	}
}

// ─── Text helpers ────────────────────────────────────────────────────────────

function textOf(message: AssistantMessage): string {
	return message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();
}

/** Split on line boundaries under Discord's limit, closing and reopening code fences across chunks. */
export function chunk(text: string, max = MAX_MESSAGE): string[] {
	const chunks: string[] = [];
	let current = "";
	let fence: string | undefined;
	const push = () => {
		if (!current.trim()) return;
		chunks.push(fence ? `${current}\n\`\`\`` : current);
		current = fence ? `${fence}\n` : "";
	};
	for (const rawLine of text.split("\n")) {
		// Hard-wrap lines longer than the limit.
		const pieces = rawLine.length > max - 20 ? rawLine.match(new RegExp(`.{1,${max - 20}}`, "g"))! : [rawLine];
		for (const line of pieces) {
			if (current.length + line.length + 1 > max - 8) push();
			current += (current && !current.endsWith("\n") ? "\n" : "") + line;
			const marker = /^\s*(```+)(\S*)/.exec(line);
			if (marker) fence = fence ? undefined : `${marker[1]}${marker[2]}`;
		}
	}
	if (current.trim()) chunks.push(current);
	return chunks;
}

function short(value: string, max = 300): string {
	const one = value.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max)}…` : one;
}

// ─── Gateway ─────────────────────────────────────────────────────────────────

export async function startDiscord(team: Team, log: (line: string) => void = console.log): Promise<() => Promise<void>> {
	const { guildId, allowedUsers } = config;
	if (!guildId || allowedUsers.size === 0) {
		throw new Error("DISCORD_GUILD_ID e DISCORD_OWNER_ID (ou DISCORD_ALLOWED_USERS) são obrigatórios no .env");
	}
	const cursors = new CursorFile(join(config.dataDir, "discord-cursors.json"));
	const clients = new Map<AgentName, Client>();
	const stops: (() => Promise<void> | void)[] = [];
	const showTools = process.env.DISCORD_SHOW_TOOLS === "1";

	for (const [name, agent] of team.agents) {
		if (!agent.config.token) {
			log(`[discord] ${name}: sem credencial (discordToken na config ou DISCORD_TOKEN_${name.toUpperCase()}), bot desativado`);
			continue;
		}
		const client = new Client({
			intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
		});
		const conversation = agent.conversation;
		const dedicated = process.env[`DISCORD_CHANNEL_${name.toUpperCase()}`]?.trim() || undefined;

		const channel = async (id: string | undefined): Promise<SendableChannels | undefined> => {
			const target = id ?? config.notifyChannelId;
			if (!target) return undefined;
			const found = await client.channels.fetch(target).catch(() => null);
			return found?.isSendable() ? found : undefined;
		};
		const routeChannel = async () => channel((await team.harness.snapshot(Route, conversation.id, context))?.channelId);
		/**
		 * Post to the conversation's channel. `reply`: the first message replies to (and pings) the person's request.
		 * `files` go with the last chunk.
		 */
		const post = async (text: string, options: { reply?: boolean; files?: { attachment: string; name: string }[] } = {}) => {
			const route = await team.harness.snapshot(Route, conversation.id, context);
			const target = await channel(route?.channelId);
			if (!target) return log(`[discord] ${name}: sem canal para postar: ${short(text, 80)}`);
			const parts = text.trim() ? chunk(text) : [""];
			for (const [index, part] of parts.entries()) {
				const first = index === 0;
				const last = index === parts.length - 1;
				const replyTo = first && options.reply ? route?.replyTo : undefined;
				await target.send({
					...(part ? { content: part } : {}),
					...(last && options.files?.length ? { files: options.files } : {}),
					...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
					allowedMentions: { parse: [], repliedUser: replyTo !== undefined },
				});
			}
		};

		/** Who wrote: Discord display name, @username, id, and the person behind it (DISCORD_PEOPLE). */
		const describeAuthor = (message: Message) => {
			const display = message.member?.displayName ?? message.author.globalName ?? message.author.username;
			const person = config.people.get(message.author.id);
			const account = `${display} (@${message.author.username}, id ${message.author.id})`;
			return { display, person, header: person ? `${person}, pela conta ${account}` : account };
		};

		/** Download attachments into the scratchpad inbox; the agent reads them from there. */
		const saveAttachments = async (message: Message): Promise<string[]> => {
			const lines: string[] = [];
			const inbox = join(scratchDirOf(name), "inbox");
			for (const attachment of message.attachments.values()) {
				const label = `${attachment.name} (${attachment.contentType ?? "tipo desconhecido"}, ${(attachment.size / 1024).toFixed(1)} KB)`;
				if (attachment.size > config.maxDownloadBytes) {
					lines.push(`[anexo não baixado, grande demais: ${label} ${attachment.url}]`);
					continue;
				}
				try {
					const response = await fetch(attachment.url);
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const path = join(inbox, `${message.id}-${attachment.name.replace(/[^\w.\-]+/g, "_")}`);
					writeFileSync(path, Buffer.from(await response.arrayBuffer()));
					lines.push(`[anexo salvo: ${path.replaceAll("\\", "/")} — ${label}]`);
				} catch (error) {
					lines.push(`[anexo não baixado (${error instanceof Error ? error.message : error}): ${label} ${attachment.url}]`);
				}
			}
			return lines;
		};

		// ── Inbound ──
		const handle = async (message: Message) => {
			if (message.author.bot || message.guildId !== guildId || !allowedUsers.has(message.author.id)) return;
			const me = client.user!.id;
			const mentioned = message.mentions.users.has(me);
			const repliedToMe = message.mentions.repliedUser?.id === me;
			if (!mentioned && !repliedToMe && message.channelId !== dedicated) return;
			const seenKey = `${name}:${message.channelId}`;
			if (BigInt(message.id) > BigInt(cursors.data.seen[seenKey] ?? "0")) cursors.data.seen[seenKey] = message.id;
			cursors.save();

			// Drop the mention of this bot; show other mentions as names instead of raw <@id>.
			let text = message.content.replace(new RegExp(`<@!?${me}>`, "g"), "");
			for (const user of message.mentions.users.values()) {
				const display = message.mentions.members?.get(user.id)?.displayName ?? user.globalName ?? user.username;
				text = text.replace(new RegExp(`<@!?${user.id}>`, "g"), `@${display}`);
			}
			text = text.trim();
			const command = text.toLowerCase();
			if (command === "!stop") {
				// Pausa completa: época incrementa, fila de colegas sai, turno ao vivo cai.
				const epoch = await holdAgent(conversation, name, "!stop no Discord", context);
				await message
					.reply({
						content: `🛑 **${name}**: em pausa (época ${epoch}). Fila de colegas retirada; pedidos novos ficam retidos. \`!retoma\` para voltar.`,
						allowedMentions: { parse: [] },
					})
					.catch(() => message.react("🛑").catch(() => {}));
				return;
			}
			if (command === "!retoma") {
				// Destrava a portaria; ninguém é acordado — a fila nova de colegas passa a ser entregue.
				const epoch = await resumeAgent(conversation, name, "!retoma no Discord", context);
				await message
					.reply({
						content: `▶️ **${name}**: retomada (época ${epoch}). Ninguém foi acordado; pedidos novos passam a ser entregues.`,
						allowedMentions: { parse: [] },
					})
					.catch(() => message.react("▶️").catch(() => {}));
				return;
			}
			if (command === "!status") {
				const live = await team.harness.snapshot(LiveDoc, conversation.id, context);
				const inbox = await team.harness.snapshot(InboxDoc, conversation.id, context);
				const epoch = await team.harness.snapshot(Epoch, conversation.id, context);
				const usage = (await team.harness.usage(context)).models;
				await message.reply({
					content:
						`**${name}**: ${live?.run ? `trabalhando (turno ${live.run.turns})` : "ociosa"}` +
						`, fila: ${inbox?.items?.length ?? 0}` +
						(epoch?.held
							? `, **em pausa** (época ${String(epoch.n)}: ${String(epoch.reason ?? "")}, por ${String(epoch.by ?? "?")})`
							: `, época ${String(epoch?.n ?? 0)}`) +
						(live?.runFailure ? `\núltima falha: ${live.runFailure.reason}` : "") +
						`\ntokens: ${Object.entries(usage).map(([m, u]) => `${m} ${u.totalTokens}`).join(", ")}`,
					allowedMentions: { parse: [] },
				});
				return;
			}
			if (command === "!reset") {
				await conversation.reset(undefined, context);
				await message.react("🧹").catch(() => {});
				return;
			}

			const fresh = await freshContextIfIdle(team.harness, conversation).catch((error) => {
				log(`[context] ${name}: reset falhou: ${error instanceof Error ? error.message : error}`);
				return { reset: false } as const;
			});
			if (fresh.reset) {
				log(`[context] ${name}: contexto renovado (${Math.round(fresh.idleMinutes)} min ociosa, ${Math.round(fresh.contextTokens / 1000)}k tokens arquivados)`);
			}
			const attachments = await saveAttachments(message);
			if (!text && attachments.length === 0) return;
			const author = describeAuthor(message);
			const content = [`[Discord] ${author.header}:`, text, ...attachments].filter(Boolean).join("\n");
			await conversation.commit(async (tx) => {
				const route = await tx.doc(Route, conversation.id);
				route.channelId = message.channelId;
				route.replyTo = message.id;
				await conversation.admit(tx, {
					type: "input",
					content,
					// Sent while busy: corrects the current run instead of waiting for it to end.
					whenBusy: "steer",
					requestId: `discord:${message.id}`,
					entry: {
						kind: "discord.message",
						data: {
							channelId: message.channelId,
							messageId: message.id,
							authorId: message.author.id,
							authorName: author.display,
							username: message.author.username,
							...(author.person ? { person: author.person } : {}),
							text,
							attachments,
						},
					},
				});
			}, context);
			await message.react("👀").catch(() => {});
		};
		client.on(Events.MessageCreate, (message) => {
			handle(message).catch((error) => log(`[discord] ${name}: ${error instanceof Error ? error.message : error}`));
		});

		// ── Catch up on messages sent while the daemon was down ──
		client.once(Events.ClientReady, async (ready) => {
			log(`[discord] ${name}: online como ${ready.user.tag}`);
			const prefix = `${name}:`;
			const channels = Object.keys(cursors.data.seen).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
			for (const id of channels) {
				const target = await ready.channels.fetch(id).catch(() => null);
				if (!target?.isTextBased() || !("messages" in target)) continue;
				const after = cursors.data.seen[`${prefix}${id}`];
				if (!after) continue;
				const missed = await target.messages.fetch({ after, limit: 50 }).catch(() => undefined);
				for (const message of [...(missed?.values() ?? [])].reverse()) await handle(message).catch(() => {});
			}
		});

		// ── Outbound ──
		const watch = await conversation.watch(context);
		let posted = cursors.data.posted[name] ?? watch.value.entries.at(-1)?.id ?? 0;
		let lastFailure = JSON.stringify((watch.value.docs["pi.live"] as LiveState | undefined)?.runFailure ?? null);
		let busy = false;
		/** Inputs this gateway submitted to ask for a turn-limit summary; their own failure is not retried. */
		const summaryInputs = new Set<string>();
		const onEntry = async (entry: EntryRecord) => {
			const message = entry.model?.[0];
			// Files from send_file: upload what the tool copied to the outbox.
			if (message?.role === "toolResult" && message.toolName === SEND_FILE_TOOL && !message.isError) {
				const details = message.details as SendFileDetails | undefined;
				const files = (details?.discordFiles ?? []).filter((f) => existsSync(f.path));
				const missing = (details?.discordFiles?.length ?? 0) - files.length;
				if (files.length > 0) {
					await post(details?.caption ?? "", { files: files.map((f) => ({ attachment: f.path, name: f.name })) });
					for (const f of files) rmSync(f.path, { force: true });
				}
				if (missing > 0) await post(`⚠️ ${missing} arquivo(s) sumiram do outbox antes do envio`);
				return;
			}
			if (message?.role !== "assistant") return;
			const assistant = message as AssistantMessage;
			for (const part of assistant.content) {
				if (part.type !== "toolCall") continue;
				const args = part.arguments as Record<string, unknown>;
				if (part.name === "ask_agent") await post(`📨 → **${String(args.agent)}**: ${short(String(args.message ?? ""), 600)}`);
				else if (part.name === "schedule") await post(`⏰ agendado (${String(args.when)}): ${short(String(args.message ?? ""))}`);
				else if (showTools) await post(`🔧 \`${part.name}\` ${short(JSON.stringify(args), 200)}`);
			}
			const text = textOf(assistant);
			const finished = !assistant.content.some((c) => c.type === "toolCall");
			if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
				if (assistant.stopReason === "error") await post(`⚠️ erro do modelo: ${short(assistant.errorMessage ?? "?", 500)}`);
			} else if (text && finished) await post(text, { reply: true });
			else if (text && showTools) await post(text);
		};
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			const { entries, docs } = call.value;
			for (const entry of entries) {
				if (entry.id <= posted) continue;
				posted = entry.id;
				await onEntry(entry).catch((error) => log(`[discord] ${name}: falha ao postar: ${error}`));
			}
			cursors.data.posted[name] = posted;
			cursors.save();
			const live = docs["pi.live"] as LiveState | undefined;
			busy = live?.run !== undefined;
			const failure = JSON.stringify(live?.runFailure ?? null);
			if (failure !== lastFailure) {
				lastFailure = failure;
				const f = live?.runFailure;
				if (f?.reason === "turn_limit" && !f.inputs.some((id) => summaryInputs.has(String(id)))) {
					// Never end silently: ask for what was done, once (a summary run that hits the limit is not retried).
					await post(`⏳ limite de rodadas atingido (${String(f.detail ?? "")}); pedindo o resumo do que foi feito...`);
					const submission = await conversation
						.submit(
							{
								type: "input",
								content: TURN_LIMIT_SUMMARY,
								entry: { kind: "team.turn-limit", data: { detail: String(f.detail ?? "") } },
								requestId: `turn-limit:${String(f.taskId)}`,
							},
							context,
						)
						.catch((error) => log(`[discord] ${name}: resumo após limite falhou: ${error}`));
					if (submission) summaryInputs.add(String(submission.id));
				} else if (f && f.reason !== "aborted" && f.reason !== "reset") {
					await post(`⚠️ execução encerrada sem resposta: \`${f.reason}\`${f.detail ? ` ${short(String(f.detail), 400)}` : ""}`);
				}
			}
		});
		// Typing indicator while the agent works.
		const typing = setInterval(() => {
			if (busy) void routeChannel().then((c) => c?.sendTyping().catch(() => {}));
		}, 8000);

		client.on(Events.Error, (error) => log(`[discord] ${name}: ${error.message}`));
		try {
			await client.login(agent.config.token);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const hint = /disallowed intents/i.test(reason)
				? " → ligue 'Message Content Intent' em Developer Portal › Bot › Privileged Gateway Intents"
				: /token/i.test(reason)
					? ` → confira DISCORD_TOKEN_${name.toUpperCase()}`
					: "";
			log(`[discord] ${name}: login falhou: ${reason}${hint}. A agente continua rodando, só sem bot.`);
			clearInterval(typing);
			await watch.stop();
			await client.destroy().catch(() => {});
			continue;
		}
		clients.set(name, client);
		stops.push(async () => {
			clearInterval(typing);
			await watch.stop();
			await client.destroy();
		});
	}

	return async () => {
		for (const stop of stops) await stop();
		cursors.flush();
	};
}
