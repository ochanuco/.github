#!/usr/bin/env node
// docs の検査。Claude Code と Codex の hook から、標準入力に hook の JSON を受けて動く。
//   docs-lint post-tool-use  書き換えた Markdown 1 つに textlint をかけ、指摘を agent に返す（止めない）
//   docs-lint stop           ターンで変わった Markdown に textlint・量・軽量モデルの評価をかけ、指摘があれば続けさせる
//   docs-lint check <file>…  textlint と量の検査だけを手で回す
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLinter, loadTextlintrc } from "textlint";

const here = dirname(fileURLToPath(import.meta.url));
const configFile = join(here, "..", ".textlintrc.json");

// README は入口なので短く保つ。ほかの docs はもう少し長くてよい
const LIMITS = {
	readme: { lines: 300, bytes: 30_000 },
	other: { lines: 500, bytes: 60_000 },
};
const REVIEW_MODEL = process.env.DOCS_LINT_MODEL || "haiku";
const REVIEW_TIMEOUT_MS = 100_000;
// 評価に渡す diff の上限。超えた分は切る
const REVIEW_MAX_CHARS = 60_000;

const isMarkdown = (p) => /\.(md|markdown)$/i.test(p) && !p.split(/[\\/]/).includes("node_modules");

// 各 repo は root の .textlintignore で、docs ではない Markdown（人格の文、古い記録など）を外せる。
// 外したファイルは、量の上限と評価からも外す
async function textlint(files, root) {
	const descriptor = await loadTextlintrc({ configFilePath: configFile, node_modulesDir: join(here, "..", "node_modules") });
	const ignoreFile = join(root, ".textlintignore");
	const linter = createLinter({ descriptor, ...(existsSync(ignoreFile) ? { ignoreFilePath: ignoreFile } : {}) });
	let results = [];
	try {
		results = await linter.lintFiles(files);
	} catch (e) {
		// 渡したファイルがすべて外されていると、textlint は対象なしとして投げる
		if (!e?.errors?.some((x) => x.type === "SearchFilesNoTargetFileError")) throw e;
	}
	return {
		checked: results.map((r) => resolve(r.filePath)),
		findings: results.flatMap((r) =>
			r.messages.map((m) => ({
				file: r.filePath,
				line: m.line,
				severity: m.severity === 2 ? "error" : "warning",
				text: `${m.message.split("\n")[0]} (${m.ruleId})`,
			})),
		),
	};
}

function size(file) {
	const text = readFileSync(file, "utf8");
	const limit = /(^|[\\/])README\.md$/i.test(file) ? LIMITS.readme : LIMITS.other;
	const lines = text.split("\n").length;
	const bytes = Buffer.byteLength(text);
	if (lines <= limit.lines && bytes <= limit.bytes) return [];
	return [
		{
			file,
			line: 1,
			severity: "error",
			text: `${lines} 行・${Math.round(bytes / 1000)}KB あり、上限（${limit.lines} 行・${limit.bytes / 1000}KB）を超えている。docs に分けるか、コードから読める細部を消す (size)`,
		},
	];
}

const format = (findings, cwd) =>
	findings.map((f) => `- ${relative(cwd, f.file)}:${f.line} ${f.severity === "error" ? "" : "[warning] "}${f.text}`).join("\n");

async function readStdin() {
	let data = "";
	for await (const chunk of process.stdin) data += chunk;
	try {
		return JSON.parse(data || "{}");
	} catch {
		return {};
	}
}

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

function tryGit(cwd, args) {
	try {
		return git(cwd, args);
	} catch {
		return null;
	}
}

// 既定のブランチから分かれてからの変更と、まだコミットしていない変更に含まれる Markdown
function changedMarkdown(root) {
	const base =
		["origin/HEAD", "origin/main", "origin/master"].map((ref) => tryGit(root, ["merge-base", "HEAD", ref])).find(Boolean) ?? "HEAD";
	const names = new Set();
	for (const out of [
		tryGit(root, ["diff", "--name-only", "--diff-filter=AM", base]),
		tryGit(root, ["ls-files", "--others", "--exclude-standard"]),
	]) {
		for (const n of (out ?? "").split("\n")) if (n && isMarkdown(n) && existsSync(join(root, n))) names.add(n);
	}
	return { base, files: [...names] };
}

// 同じ中身を何度も評価しないよう、評価した中身のハッシュを git の管理領域に残す
function reviewedStore(root) {
	const dir = join(resolve(root, git(root, ["rev-parse", "--git-common-dir"])), "docs-lint");
	const file = join(dir, "reviewed.json");
	let seen = {};
	try {
		seen = JSON.parse(readFileSync(file, "utf8"));
	} catch {}
	return {
		has: (name, hash) => seen[name] === hash,
		add: (name, hash) => {
			seen[name] = hash;
		},
		save: () => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, JSON.stringify(seen));
		},
	};
}

const RUBRIC = `あなたは技術文書のレビュアーです。下の Markdown の変更を、次の観点に限って見てください。

1. コードやテストを読めば分かる実装の細部（リトライの秒数、内部のキー名、ログに何を出すか、関数の呼び出し順など）を書いている
2. 経緯・試したこと・やめた案・「〜は後の PR で」など、最終の状態ではないことを書いている
3. 同じ事実を、同じ変更の中の別の場所にも書いている
4. README が概要と入口の役割を超えて、細かい挙動の仕様まで抱えている
5. 日本語の文で **太字** や *斜体* を強調に使っている（英語の文と、識別子のバッククォートは対象外）
6. 日本語の文を「〜だけ。」「〜のみ。」や体言止めで切っている
7. 3 つ以上の技術用語やコンポーネントを「、」や「・」で 1 文に並べている（箇条書きにすべき）

指摘は、変更で足した行（diff の + の行）に限ります。確信の持てないものは挙げません。
指摘が無ければ、OK とだけ書いてください。
指摘があれば、1 行に 1 つ「<ファイルのパス>:<行番号> <観点の番号> <何がどう問題か、短く>」の形で書き、ほかには何も書かないでください。`;

function review(root, base, files) {
	let diff = "";
	for (const name of files) {
		const tracked = tryGit(root, ["ls-files", "--error-unmatch", name]) !== null;
		const part = tracked
			? (tryGit(root, ["diff", "-U2", base, "--", name]) ?? "")
			: `--- /dev/null\n+++ b/${name}\n${readFileSync(join(root, name), "utf8")
					.split("\n")
					.map((l, i) => `+${i + 1}: ${l}`)
					.join("\n")}`;
		diff += `${part}\n`;
	}
	if (!diff.trim()) return [];
	if (diff.length > REVIEW_MAX_CHARS) diff = `${diff.slice(0, REVIEW_MAX_CHARS)}\n（ここで切った）`;
	const r = spawnSync(
		"claude",
		[
			"-p",
			"--model",
			REVIEW_MODEL,
			"--tools",
			"",
			"--strict-mcp-config",
			"--setting-sources",
			"",
			"--no-session-persistence",
			"--output-format",
			"text",
		],
		{
			cwd: root,
			input: `${RUBRIC}\n\n${diff}`,
			encoding: "utf8",
			timeout: REVIEW_TIMEOUT_MS,
			// 評価の Claude 自身の Stop で、この hook がまた評価を呼ばないようにする
			env: { ...process.env, DOCS_LINT_NESTED: "1" },
		},
	);
	if (r.status !== 0 || !r.stdout) return [];
	const out = r.stdout.trim();
	if (out === "OK") return [];
	return out
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => /^\S+:\d+\s/.test(l))
		.map((l) => {
			const [, file, line, text] = l.match(/^(\S+):(\d+)\s+(.*)$/);
			return { file: join(root, file), line: Number(line), severity: "error", text: `${text} (review)` };
		});
}

async function postToolUse() {
	const input = await readStdin();
	const file = input.tool_input?.file_path;
	if (!file || !isMarkdown(file) || !existsSync(file)) return;
	const root = tryGit(dirname(file), ["rev-parse", "--show-toplevel"]) ?? input.cwd ?? process.cwd();
	const { checked, findings } = await textlint([file], root);
	if (checked.length === 0) return;
	findings.push(...size(file));
	if (findings.length === 0) return;
	process.stdout.write(
		JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PostToolUse",
				additionalContext: `docs-lint の指摘（${file}）。直せるものは直す:\n${format(findings, input.cwd ?? process.cwd())}`,
			},
		}),
	);
}

async function stop() {
	const input = await readStdin();
	if (process.env.DOCS_LINT_NESTED || input.stop_hook_active) return;
	const cwd = input.cwd ?? process.cwd();
	const root = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!root) return;
	const { base, files } = changedMarkdown(root);
	const store = reviewedStore(root);
	const hashes = new Map(files.map((n) => [n, createHash("sha256").update(readFileSync(join(root, n))).digest("hex")]));
	const pending = files.filter((n) => !store.has(n, hashes.get(n)));
	if (pending.length === 0) return;
	const lint = await textlint(
		pending.map((n) => join(root, n)),
		root,
	);
	const kept = pending.filter((n) => lint.checked.includes(resolve(root, n)));
	const findings = [
		...lint.findings.filter((f) => f.severity === "error"),
		...kept.map((n) => join(root, n)).flatMap(size),
		...(kept.length ? review(root, base, kept) : []),
	];
	for (const n of pending) store.add(n, hashes.get(n));
	store.save();
	if (findings.length === 0) return;
	process.stdout.write(
		JSON.stringify({
			decision: "block",
			reason: `docs-lint が変更した Markdown に次の指摘を出した。直すか、直さない理由があればそれを報告に書いてから終える:\n${format(findings, root)}`,
		}),
	);
}

async function check(files) {
	const targets = files.filter((f) => existsSync(f) && statSync(f).isFile() && isMarkdown(f));
	const { checked, findings } = await textlint(targets, process.cwd());
	findings.push(...checked.flatMap(size));
	if (findings.length) process.stdout.write(`${format(findings, process.cwd())}\n`);
	if (process.env.GITHUB_ACTIONS === "true") {
		for (const f of findings) {
			const text = f.text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
			process.stdout.write(`::${f.severity} file=${relative(process.cwd(), f.file)},line=${f.line}::${text}\n`);
		}
	}
	process.exitCode = findings.some((f) => f.severity === "error") ? 1 : 0;
}

const [command, ...args] = process.argv.slice(2);
try {
	if (command === "post-tool-use") await postToolUse();
	else if (command === "stop") await stop();
	else if (command === "check") await check(args);
	else {
		process.stderr.write("usage: docs-lint <post-tool-use|stop|check <file>...>\n");
		process.exitCode = 2;
	}
} catch (e) {
	// hook の失敗で agent の作業を止めない。check のときだけ失敗として返す
	process.stderr.write(`docs-lint: ${e?.stack ?? e}\n`);
	if (command === "check") process.exitCode = 2;
}
