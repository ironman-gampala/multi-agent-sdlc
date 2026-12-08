import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
export interface SourceFile {
  path: string;
  content: string;
}

export const LIMITS = { maxFiles: 60, maxFileBytes: 100_000, maxTotalBytes: 1_500_000 };

// The orchestrator owns these: generated code may not replace them.
const RESERVED = new Set(["Dockerfile", ".dockerignore"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "data"]);

export const DOCKERFILE = `# Written by Multi-Agent SDLC. Builds the generated app.
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data
COPY package*.json ./
RUN npm install --ignore-scripts --no-audit --no-fund --omit=dev
COPY . .
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
`;

export const DOCKERIGNORE = "node_modules\ndata\n.git\n";

export class WorkspaceError extends Error {}

/** Validates a model-supplied relative path. Rejects anything that could escape the workspace. */
export function safeRelPath(p: string, opts: { prefix?: string } = {}): string {
  const norm = path.posix.normalize(p.replace(/\\/g, "/").trim());
  if (!norm || norm === "." || norm.startsWith("/") || norm.startsWith("../") || norm === ".." || norm.includes("\0")) {
    throw new WorkspaceError(`Unsafe file path: ${p}`);
  }
  const parts = norm.split("/");
  if (parts.some((s) => s === ".." || s.startsWith(".") || SKIP_DIRS.has(s))) throw new WorkspaceError(`File path not allowed: ${p}`);
  if (RESERVED.has(norm)) throw new WorkspaceError(`${norm} is written by the orchestrator, not by agents`);
  if (opts.prefix && !norm.startsWith(opts.prefix)) throw new WorkspaceError(`File path must start with ${opts.prefix}: ${p}`);
  return norm;
}

export class Workspace {
  constructor(readonly dir: string) {}

  static forRun(root: string, runId: string) {
    return new Workspace(path.join(root, "workspaces", runId));
  }

  async apply(files: SourceFile[], deletePaths: string[] = [], opts: { prefix?: string } = {}): Promise<string[]> {
    await mkdir(this.dir, { recursive: true });
    const written: string[] = [];
    for (const d of deletePaths) {
      const rel = safeRelPath(d, opts);
      await rm(path.join(this.dir, rel), { force: true });
    }
    for (const f of files) {
      const rel = safeRelPath(f.path, opts);
      if (Buffer.byteLength(f.content) > LIMITS.maxFileBytes) throw new WorkspaceError(`${rel} is larger than ${LIMITS.maxFileBytes} bytes`);
      const abs = path.join(this.dir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, f.content);
      written.push(rel);
    }
    const all = await this.list();
    const total = all.reduce((a, f) => a + f.size, 0);
    if (all.length > LIMITS.maxFiles) throw new WorkspaceError(`Project has ${all.length} files; the limit is ${LIMITS.maxFiles}`);
    if (total > LIMITS.maxTotalBytes) throw new WorkspaceError(`Project is ${total} bytes; the limit is ${LIMITS.maxTotalBytes}`);
    return written;
  }

  async list(): Promise<{ path: string; size: number }[]> {
    const out: { path: string; size: number }[] = [];
    const walk = async (rel: string) => {
      let entries;
      try {
        entries = await readdir(path.join(this.dir, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile() && !RESERVED.has(r)) out.push({ path: r, size: (await stat(path.join(this.dir, r))).size });
      }
    };
    await walk("");
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(rel: string): Promise<string> {
    return readFile(path.join(this.dir, safeRelPath(rel)), "utf8");
  }

  async readAll(opts: { excludePrefix?: string } = {}): Promise<SourceFile[]> {
    const files = await this.list();
    return Promise.all(
      files.filter((f) => !opts.excludePrefix || !f.path.startsWith(opts.excludePrefix)).map(async (f) => ({ path: f.path, content: await this.read(f.path) })),
    );
  }

  /** Writes the orchestrator-owned build files. */
  async prepareBuild(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(path.join(this.dir, "Dockerfile"), DOCKERFILE);
    await writeFile(path.join(this.dir, ".dockerignore"), DOCKERIGNORE);
  }

  /** Checks the app contract that the orchestrator can verify without running anything. */
  async checkContract(allowedDeps: string[]): Promise<string[]> {
    const problems: string[] = [];
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(await this.read("package.json"));
    } catch {
      return ["package.json is missing or is not valid JSON"];
    }
    if (!pkg.scripts?.test) problems.push('package.json has no "test" script');
    const deps = Object.keys(pkg.dependencies ?? {});
    const bad = deps.filter((d) => !allowedDeps.includes(d));
    if (bad.length) problems.push(`Dependencies not on the allowlist: ${bad.join(", ")}`);
    if (Object.keys(pkg.devDependencies ?? {}).length) problems.push("devDependencies are not allowed (tests use node:test)");
    try {
      await this.read("server.js");
    } catch {
      problems.push("server.js is missing at the project root");
    }
    // Generated app code (not tests) may not spawn processes or evaluate strings as code.
    const BANNED: [RegExp, string][] = [
      [/\b(require\(\s*['"](node:)?child_process['"]\s*\)|from\s+['"](node:)?child_process['"])/, "child_process"],
      [/\beval\s*\(/, "eval()"],
      [/\bnew\s+Function\s*\(/, "new Function()"],
      [/\b(require\(\s*['"](node:)?vm['"]\s*\)|from\s+['"](node:)?vm['"])/, "the vm module"],
      [/process\.binding\s*\(/, "process.binding()"],
    ];
    for (const f of await this.list()) {
      if (!/\.(c|m)?js$/.test(f.path) || /^(test|qa_tests)\//.test(f.path)) continue;
      const src = await this.read(f.path);
      for (const [re, what] of BANNED) if (re.test(src)) problems.push(`${f.path} uses ${what}, which is not allowed in app code`);
    }
    return problems;
  }

  async remove(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}
