/**
 * dsh-deepseek-usage — DeepSeek API 余额与用量查看插件。
 *
 * 提供 `/usage` 命令：
 *   - 余额：实时查询官方 GET /user/balance（真实、权威）。
 *   - 用量：DeepSeek 官方 API 没有公开的用量查询接口，因此本插件汇总
 *     DSH 本机会话日志（$DSH_HOME/sessions 下的 session.jsonl[.zstd]）中
 *     记录的 token 用量，并实时跟踪插件运行期间的用量事件。
 *
 * 零运行时依赖（仅 node: 内建模块），API key 依次从：
 *   1. 官方 credentials 服务（.credentials.yaml 等）
 *   2. $DEEPSEEK_API_KEY 环境变量
 *   3. $DSH_HOME/.credentials.yaml 中的 DEEPSEEK_API_KEY 行
 * 解析。
 */
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

export const name = 'deepseek-usage';
export const inject = ['commands'];

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const API_KEY_REF = 'DEEPSEEK_API_KEY';
const BASE_URL_ENV = 'DEEPSEEK_BASE_URL';
const LEDGER_FILENAME = 'deepseek-usage.json';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Resolve the DSH home directory, mirroring @deepseek-ai/dsh-home-paths. */
function dshHome() {
	const env = process.env.DSH_HOME;
	return env !== void 0 && env.trim().length > 0 ? env : join(homedir(), '.dsh');
}

function ledgerPath() {
	return join(dshHome(), 'storages', LEDGER_FILENAME);
}

function baseUrlOf() {
	const env = process.env[BASE_URL_ENV];
	return env !== void 0 && env.trim().length > 0 ? env.trim().replace(/\/+$/u, '') : DEFAULT_BASE_URL;
}

/**
 * Resolve the DeepSeek API key without importing any @deepseek-ai package:
 * credentials service first, then the ambient environment, then the
 * credentials YAML file.
 */
async function resolveApiKey(ctx) {
	try {
		const credentials = ctx.get('credentials');
		if (credentials !== void 0 && typeof credentials.resolve === 'function') {
			const hit = await credentials.resolve(API_KEY_REF);
			if (hit !== void 0 && typeof hit.value === 'string' && hit.value.trim().length > 0) return hit.value.trim();
		}
	} catch {
		/* fall through to the next source */
	}
	const ambient = process.env[API_KEY_REF];
	if (ambient !== void 0 && ambient.trim().length > 0) return ambient.trim();
	try {
		const text = await readFile(join(dshHome(), '.credentials.yaml'), 'utf8');
		const match = text.match(new RegExp(`^\\s*${API_KEY_REF}\\s*:\\s*(.+?)\\s*$`, 'm'));
		if (match !== null) {
			let value = match[1].trim();
			if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
				value = value.slice(1, -1);
			}
			if (value.length > 0) return value;
		}
	} catch {
		/* no credential file */
	}
	return void 0;
}

/** Query the DeepSeek balance endpoint. */
async function fetchBalance(apiKey, baseUrl) {
	const response = await fetch(`${baseUrl}/user/balance`, {
		headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
		signal: AbortSignal.timeout(15000)
	});
	const text = await response.text();
	let body = null;
	try {
		body = text.length > 0 ? JSON.parse(text) : null;
	} catch {
		body = null;
	}
	if (!response.ok) {
		const detail = body !== null && body.error !== void 0 && typeof body.error.message === 'string'
			? `: ${body.error.message}`
			: '';
		throw new Error(`DeepSeek balance API ${response.status}${detail}`);
	}
	return body;
}

// ---------------------------------------------------------------------------
// Usage ledger: per-step token usage keyed by "sessionId:turn:step".
// Live events and log backfills merge into the same key space, so totals are
// idempotent and never double-count.
// ---------------------------------------------------------------------------

function emptyLedger() {
	return {
		unit: { name: 'deepseek-usage', version: 1 },
		steps: {},
		logs: {},
		updatedAt: null
	};
}

async function loadLedger() {
	try {
		const parsed = JSON.parse(await readFile(ledgerPath(), 'utf8'));
		if (parsed !== null && typeof parsed === 'object' && typeof parsed.steps === 'object' && parsed.steps !== null) {
			return parsed;
		}
	} catch {
		/* no ledger yet */
	}
	return emptyLedger();
}

function mergeStep(ledger, sessionId, turn, step, usage, model, time) {
	if (sessionId === '' || !Number.isInteger(turn) || !Number.isInteger(step) || usage === null || typeof usage !== 'object') return;
	const key = `${sessionId}:${turn}:${step}`;
	const current = ledger.steps[key];
	// A later summary for the same step wins; never subtract.
	const merged = {
		inputTokens: Math.max(current?.inputTokens ?? 0, usage.inputTokens ?? 0),
		outputTokens: Math.max(current?.outputTokens ?? 0, usage.outputTokens ?? 0),
		cacheReadTokens: Math.max(current?.cacheReadTokens ?? 0, usage.cacheReadTokens ?? 0),
		reasoningTokens: Math.max(current?.reasoningTokens ?? 0, usage.reasoningTokens ?? 0)
	};
	if (model !== void 0) merged.model = model;
	if (Number.isFinite(time) && time > 0) merged.time = time;
	ledger.steps[key] = merged;
}

/** Serialize ledger writes so concurrent event bursts cannot interleave. */
function createLedgerSaver(ledger) {
	let tail = Promise.resolve();
	return function queueSave() {
		ledger.updatedAt = new Date().toISOString();
		tail = tail.then(async () => {
			try {
				await mkdir(dirname(ledgerPath()), { recursive: true });
				await writeFile(ledgerPath(), JSON.stringify(ledger, null, 2));
			} catch {
				/* ledger writes must never crash the host */
			}
		});
		return tail;
	};
}

// ---------------------------------------------------------------------------
// Session log scanning (zstd multi-frame or plaintext JSONL).
// ---------------------------------------------------------------------------

function decodeZstdFrames(buffer) {
	// DSH appends session events as concatenated zstd frames; Node's
	// zstdDecompressSync decodes a single frame, so scan frame magic bytes and
	// decode each frame separately, exactly like dsh-session-persistence-jsonl.
	const parts = [];
	let cursor = 0;
	while (true) {
		const start = buffer.indexOf(ZSTD_MAGIC, cursor);
		if (start === -1) break;
		const end = buffer.indexOf(ZSTD_MAGIC, start + ZSTD_MAGIC.length);
		const frame = buffer.subarray(start, end === -1 ? buffer.length : end);
		try {
			parts.push(zstdDecompressSync(frame));
		} catch {
			/* skip one corrupt frame */
		}
		cursor = start + ZSTD_MAGIC.length;
	}
	return Buffer.concat(parts).toString('utf8');
}

/** Extract per-step usage from one session log; returns the number of usage records parsed. */
async function scanSessionLog(ledger, sessionDirPath, sessionId, fileName, marker) {
	const file = join(sessionDirPath, fileName);
	let current;
	try {
		current = await stat(file);
	} catch {
		return 0;
	}
	if (!current.isFile()) return 0;
	const previous = marker !== void 0 ? marker[file] : void 0;
	if (previous !== void 0 && previous.size === current.size && previous.mtimeMs === current.mtimeMs) return 0;

	let text = '';
	if (fileName.endsWith('.zstd')) {
		try {
			text = decodeZstdFrames(await readFile(file));
		} catch {
			marker[file] = { size: current.size, mtimeMs: current.mtimeMs };
			return 0;
		}
	} else {
		try {
			text = await readFile(file, 'utf8');
		} catch {
			return 0;
		}
	}

	let lastModel;
	let parsed = 0;
	for (const line of text.split('\n')) {
		if (line.length === 0) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event === null || typeof event !== 'object' || (event.type !== 'assistant/message' && event.type !== 'assistant/chunk')) continue;
		const data = event.data;
		if (data === null || typeof data !== 'object') continue;
		if (event.type === 'assistant/message') {
			const source = data.message !== null && typeof data.message === 'object' ? data.message.source : void 0;
			if (source !== void 0 && typeof source.model === 'string') lastModel = source.model;
			continue;
		}
		// assistant/chunk
		const chunk = data.chunk;
		if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage' || chunk.usage === null || typeof chunk.usage !== 'object') continue;
		mergeStep(ledger, sessionId, data.turn, data.step, chunk.usage, lastModel, event.time);
		parsed += 1;
	}
	marker[file] = { size: current.size, mtimeMs: current.mtimeMs };
	return parsed;
}

/** Scan every session log under $DSH_HOME/sessions; returns {files, steps}. */
async function scanAllSessionLogs(ledger) {
	const root = join(dshHome(), 'sessions');
	let workspaces;
	try {
		workspaces = await readdir(root, { withFileTypes: true });
	} catch {
		return { files: 0, steps: 0 };
	}
	const markers = ledger.logs;
	let files = 0;
	let steps = 0;
	for (const workspace of workspaces) {
		if (!workspace.isDirectory()) continue;
		const workspaceDir = join(root, workspace.name);
		let sessionDirs;
		try {
			sessionDirs = await readdir(workspaceDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const sessionDir of sessionDirs) {
			if (!sessionDir.isDirectory()) continue;
			const sessionDirPath = join(workspaceDir, sessionDir.name);
			for (const fileName of ['session.jsonl.zstd', 'session.jsonl']) {
				const parsed = await scanSessionLog(ledger, sessionDirPath, sessionDir.name, fileName, markers);
				if (parsed > 0) {
					files += 1;
					steps += parsed;
				}
			}
		}
	}
	return { files, steps };
}

// ---------------------------------------------------------------------------
// Report formatting.
// ---------------------------------------------------------------------------

function summarize(ledger) {
	const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 };
	const byModel = {};
	const sessions = new Set();
	let lastTime = 0;
	for (const [key, usage] of Object.entries(ledger.steps)) {
		const sessionId = key.split(':')[0];
		sessions.add(sessionId);
		totals.inputTokens += usage.inputTokens ?? 0;
		totals.outputTokens += usage.outputTokens ?? 0;
		totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
		totals.reasoningTokens += usage.reasoningTokens ?? 0;
		if (usage.time !== void 0 && usage.time > lastTime) lastTime = usage.time;
		if (typeof usage.model === 'string' && usage.model.length > 0) {
			const row = byModel[usage.model] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 };
			row.inputTokens += usage.inputTokens ?? 0;
			row.outputTokens += usage.outputTokens ?? 0;
			row.cacheReadTokens += usage.cacheReadTokens ?? 0;
			row.reasoningTokens += usage.reasoningTokens ?? 0;
		}
	}
	return { totals, byModel, sessionCount: sessions.size, lastTime };
}

function fmtNumber(value) {
	return Number(value).toLocaleString('en-US');
}

function fmtTime(ms) {
	if (!(ms > 0)) return '—';
	return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
}

function formatBalance(body) {
	const lines = ['[余额] 实时查询'];
	if (body === null || typeof body !== 'object') {
		lines.push('  接口返回为空');
		return lines;
	}
	lines.push(`  账户可用: ${body.is_available === true ? '是' : '否'}`);
	const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
	if (infos.length === 0) {
		lines.push('  无余额信息');
		return lines;
	}
	for (const info of infos) {
		const currency = String(info.currency ?? '?');
		const total = info.total_balance ?? '0';
		const topped = info.topped_up_balance ?? '0';
		const granted = info.granted_balance ?? '0';
		lines.push(`  ${currency.padEnd(3)} 总余额 ${total} | 充值 ${topped} | 赠送 ${granted}`);
	}
	return lines;
}

function formatUsage(summary, scanned, live) {
	const lines = ['[用量] 本机累计（会话日志 + 实时跟踪）'];
	lines.push(`  输入 tokens:      ${fmtNumber(summary.totals.inputTokens)}`);
	lines.push(`  输出 tokens:      ${fmtNumber(summary.totals.outputTokens)}`);
	lines.push(`  缓存读取 tokens:  ${fmtNumber(summary.totals.cacheReadTokens)}`);
	lines.push(`  推理 tokens:      ${fmtNumber(summary.totals.reasoningTokens)}`);
	lines.push(`  会话数: ${summary.sessionCount} | 最近活动: ${fmtTime(summary.lastTime)}`);
	const models = Object.entries(summary.byModel);
	if (models.length > 0) {
		lines.push('');
		lines.push('  按模型:');
		for (const [model, row] of models.sort((a, b) => b[1].inputTokens - a[1].inputTokens)) {
			lines.push(`  • ${model}: 输入 ${fmtNumber(row.inputTokens)} / 输出 ${fmtNumber(row.outputTokens)} / 缓存 ${fmtNumber(row.cacheReadTokens)} / 推理 ${fmtNumber(row.reasoningTokens)}`);
		}
	}
	if (scanned !== void 0) lines.push(`  （本次扫描 ${scanned.files} 个日志文件，合并 ${scanned.steps} 条用量记录${live ? '，实时跟踪中' : ''}）`);
	return lines;
}

// ---------------------------------------------------------------------------
// Command handler.
// ---------------------------------------------------------------------------

async function executeUsage(ctx, ledger, queueSave, rawInput) {
	const input = rawInput.trim().toLowerCase();
	const onlyBalance = input === 'balance';

	const apiKey = await resolveApiKey(ctx);
	if (apiKey === void 0) {
		return {
			kind: 'error',
			text: [
				'未找到 DeepSeek API key。',
				`请通过以下任一方式配置 ${API_KEY_REF}：`,
				`  1. 在 Web 界面「设置 → 模型」中填写（写入 $DSH_HOME/.credentials.yaml）`,
				`  2. 导出环境变量 ${API_KEY_REF}`,
				`  3. 在 $DSH_HOME/.credentials.yaml 中添加: ${API_KEY_REF}: sk-...`
			].join('\n')
		};
	}

	const baseUrl = baseUrlOf();
	const lines = ['DeepSeek API 用量与余额', '================================'];

	if (onlyBalance) {
		try {
			const body = await fetchBalance(apiKey, baseUrl);
			lines.push(...formatBalance(body));
		} catch (error) {
			lines.push('[余额] 实时查询');
			lines.push(`  查询失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	} else {
		// Full report: usage (incremental log scan) then balance (live).
		// Scan merges into the shared in-memory ledger and persists it, so the
		// on-disk ledger stays in sync and later calls are incremental.
		const scanned = await scanAllSessionLogs(ledger);
		if (scanned.steps > 0 || scanned.files > 0) queueSave();
		lines.push(...formatUsage(summarize(ledger), scanned, liveTracking));
		lines.push('');
		try {
			const body = await fetchBalance(apiKey, baseUrl);
			lines.push(...formatBalance(body));
		} catch (error) {
			lines.push('[余额] 实时查询');
			lines.push(`  查询失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	lines.push('');
	lines.push('说明: DeepSeek 官方 API 未提供用量查询接口，用量由本机 DSH 会话日志');
	lines.push('汇总（含插件安装前的历史）；余额为官方接口实时数据。');
	return {
		kind: 'success',
		text: lines.join('\n')
	};
}

// ---------------------------------------------------------------------------
// Live usage tracking.
// ---------------------------------------------------------------------------

const modelBySession = new Map();
let liveTracking = false;

function startLiveTracking(ctx, ledger, queueSave) {
	liveTracking = true;
	ctx.on('session/event', (session, event) => {
		try {
			if (event === null || typeof event !== 'object' || (event.type !== 'assistant/message' && event.type !== 'assistant/chunk')) return;
			const data = event.data;
			if (data === null || typeof data !== 'object') return;
			const sessionId = session !== null && typeof session === 'object' && session.id !== void 0 ? String(session.id) : '';
			if (sessionId === '') return;
			if (event.type === 'assistant/message') {
				const source = data.message !== null && typeof data.message === 'object' ? data.message.source : void 0;
				if (source !== void 0 && typeof source.model === 'string') modelBySession.set(sessionId, source.model);
				return;
			}
			const chunk = data.chunk;
			if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage' || chunk.usage === null || typeof chunk.usage !== 'object') return;
			mergeStep(ledger, sessionId, data.turn, data.step, chunk.usage, modelBySession.get(sessionId), event.time);
			queueSave();
		} catch {
			/* observation must never crash the session pipeline */
		}
	});
}

export function apply(ctx) {
	let ledger = null;
	let queueSave = null;
	const ensureLedger = async () => {
		if (ledger === null) {
			ledger = await loadLedger();
			queueSave = createLedgerSaver(ledger);
			startLiveTracking(ctx, ledger, () => queueSave());
		}
		return ledger;
	};

	// Warm the ledger in the background so the first /usage is fast.
	void ensureLedger().then(async (warmLedger) => {
		try {
			const scanned = await scanAllSessionLogs(warmLedger);
			if (scanned.steps > 0) queueSave();
		} catch {
			/* background warm-up is best-effort */
		}
	});

	ctx.commands.register({
		name: 'usage',
		description: '查看当前 DeepSeek API 余额与本机累计 token 用量',
		input: {
			hint: '[balance|rescan]',
			images: false
		},
		handler: async (invocation) => {
			await ensureLedger();
			return executeUsage(ctx, ledger, () => queueSave(), invocation.rawInput);
		}
	});
}
