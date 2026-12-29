import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Runs the real scan script of the workflow (weekly mode) against throwaway repositories.
// Only the network is replaced: gh returns nothing, gitleaks reports no finding.
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const skip = process.platform === "win32" && !existsSync(bash) ? "Git Bash not found" : false;

const workflow = readFileSync(".github/workflows/public-guard.yml", "utf8").replace(/\r\n/g, "\n");
const marker = " ".repeat(8) + "run: |\n";
const script = workflow.slice(workflow.indexOf(marker) + marker.length).replace(/^ {10}/gm, "");
const allow = /^ +ALLOW: '(.*)'$/m.exec(workflow)?.[1] ?? "";

const MARK = "acmecorp";
const FILE = "test/sample.txt";
const KNOWN = ".github/public-guard-known.txt";

class Sandbox {
  readonly root = mkdtempSync(path.join(tmpdir(), "public-guard-"));
  readonly repo = path.join(this.root, "repo");

  constructor() {
    const origin = path.join(this.root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    execFileSync("git", ["init", "-q", "-b", "main", this.repo]);
    this.git("remote", "add", "origin", origin);
    this.commit("README.md", "clean\n");
    this.git("push", "-q", "origin", "main");
  }

  git(...args: string[]): string {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null"];
    return execFileSync("git", ["-C", this.repo, ...identity, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  }

  commit(file: string, content: string): string {
    const target = path.join(this.repo, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    this.git("add", "--", file);
    this.git("commit", "-q", "-m", "change");
    return this.git("rev-parse", "HEAD");
  }

  /** Leaves the commits only behind refs/pull/<n>/head, like a merged and rewritten pull request. */
  pullRequest(n: number, ...contents: string[]): string[] {
    this.git("switch", "-q", "-c", "work", "main");
    const shas = contents.map((content) => this.commit(FILE, content));
    this.git("push", "-q", "origin", `HEAD:refs/pull/${n}/head`);
    this.git("switch", "-q", "main");
    this.git("branch", "-q", "-D", "work");
    return shas;
  }

  scan(): { status: number | null; output: string } {
    const temp = path.join(this.root, "temp");
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp);
    const stubs = [
      "gh() { :; }",
      "curl() { :; }",
      "sha256sum() { cat > /dev/null; }",
      `tar() { printf '#!/bin/sh\\nprintf "[]" > "$RUNNER_TEMP/gl.json"\\n' > "$RUNNER_TEMP/gitleaks"; chmod +x "$RUNNER_TEMP/gitleaks"; }`,
    ].join("\n");
    const file = path.join(this.root, "scan.sh");
    writeFileSync(file, `${stubs}\n${script}`);
    const result = spawnSync(bash, [file.replaceAll("\\", "/")], {
      cwd: this.repo,
      encoding: "utf8",
      env: {
        ...process.env, MARKERS: `(?i)(?:${MARK})`, ALLOW: allow, EVENT: "schedule", BEFORE: "", BASE: "",
        HEAD: this.git("rev-parse", "HEAD"), DEFAULT: "main", GITHUB_REPOSITORY: "acme/example",
        RUNNER_TEMP: temp.replaceAll("\\", "/"),
      },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }
}

function inSandbox(run: (box: Sandbox) => void): () => void {
  return () => {
    const box = new Sandbox();
    try {
      run(box);
    } finally {
      rmSync(box.root, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

const finding = (sha: string, line: number) => `::error::customer marker: ${FILE}:${line} (commit ${sha.slice(0, 12)})`;

test("public-guard: a finding behind a pull request ref is red without an entry", { skip }, inSandbox((box) => {
  const [sha = ""] = box.pullRequest(1, `a\n${MARK}\n`);
  const { status, output } = box.scan();
  assert.equal(status, 1, output);
  assert.ok(output.includes(finding(sha, 2)), output);
  assert.ok(output.includes("1 findings."), output);
}));

test("public-guard: exactly the listed finding is skipped", { skip }, inSandbox((box) => {
  const [sha = ""] = box.pullRequest(1, `a\n${MARK}\n`);
  box.commit(KNOWN, `# comment\n${sha}:${FILE}:2\n`);
  const { status, output } = box.scan();
  assert.equal(status, 0, output);
  assert.ok(output.includes("No findings."), output);
}));

test("public-guard: the same line in another commit is still red", { skip }, inSandbox((box) => {
  const [known = "", next = ""] = box.pullRequest(1, `a\n${MARK}\n`, `b\n${MARK}\n`);
  box.commit(KNOWN, `${known}:${FILE}:2\n`);
  const { status, output } = box.scan();
  assert.equal(status, 1, output);
  assert.ok(output.includes(finding(next, 2)), output);
  assert.ok(!output.includes(finding(known, 2)), output);
}));

test("public-guard: another line in a listed commit is still red", { skip }, inSandbox((box) => {
  const [sha = ""] = box.pullRequest(1, `${MARK}\n${MARK}\n`);
  box.commit(KNOWN, `${sha}:${FILE}:2\n`);
  const { status, output } = box.scan();
  assert.equal(status, 1, output);
  assert.ok(output.includes(finding(sha, 1)), output);
  assert.ok(!output.includes(finding(sha, 2)), output);
}));

test("public-guard: a new finding on main is red despite the list", { skip }, inSandbox((box) => {
  const [known = ""] = box.pullRequest(1, `a\n${MARK}\n`);
  box.commit(KNOWN, `${known}:${FILE}:2\n`);
  const fresh = box.commit(FILE, `a\n${MARK}\n`);
  const { status, output } = box.scan();
  assert.equal(status, 1, output);
  assert.ok(output.includes(finding(fresh, 2)), output);
}));

test("public-guard: a commit SHA alone or a shortened SHA skips nothing", { skip }, inSandbox((box) => {
  const [sha = ""] = box.pullRequest(1, `a\n${MARK}\n`);
  box.commit(KNOWN, `${sha}\n${sha.slice(0, 12)}:${FILE}:2\n`);
  const { status, output } = box.scan();
  assert.equal(status, 1, output);
  assert.ok(output.includes(finding(sha, 2)), output);
}));
