import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const EXTENSION_SUFFIXES = [".js", ".mjs", ".cjs", ".ts"];

export function checkExecutable(command, args = ["--version"]) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 5_000 });
  return {
    available: result.status === 0 && !result.error,
    output: String(result.stdout || result.stderr || result.error?.message || "").trim(),
  };
}

export function verifyRuntimeDependencies() {
  const git = checkExecutable("git");
  if (!git.available) {
    throw new Error(
      "git is required for Letta MemFS but is not installed. " +
      "Ensure nixpacks.toml installs the git apt package before starting this service.",
    );
  }

  const curl = checkExecutable("curl");
  if (!curl.available) {
    console.warn("[lincoln] curl is unavailable; MemFS diagnostics will be limited.");
  }

  console.log(`[lincoln] Runtime dependency check: ${git.output}`);
  if (curl.available) console.log(`[lincoln] Runtime dependency check: ${curl.output.split("\n")[0]}`);
}

export function installBundledExtensions({
  projectDir = process.cwd(),
  lettaDir = join(homedir(), ".letta"),
} = {}) {
  const sourceDir = join(projectDir, "extensions");
  const targetDir = join(lettaDir, "extensions");

  if (!existsSync(sourceDir)) {
    console.log("[lincoln] No bundled extensions directory; skipping extension bootstrap.");
    return [];
  }

  mkdirSync(targetDir, { recursive: true });
  const installed = [];

  for (const name of readdirSync(sourceDir).sort()) {
    if (!EXTENSION_SUFFIXES.some((suffix) => name.endsWith(suffix))) continue;

    const source = join(sourceDir, name);
    const target = join(targetDir, basename(name));
    const sourceContent = readFileSync(source);
    const targetContent = existsSync(target) ? readFileSync(target) : null;

    if (!targetContent || !sourceContent.equals(targetContent)) {
      copyFileSync(source, target);
      console.log(`[lincoln] Installed trusted extension: ${name}`);
    } else {
      console.log(`[lincoln] Trusted extension already current: ${name}`);
    }

    installed.push(target);
  }

  return installed;
}

// Railway containers can start without the agent's MemFS checkout even when
// the remote repository exists. Restore it before starting the Discord runtime.
export function prepareAgentMemory({
  agentId,
  lettaDir = join(homedir(), ".letta"),
  baseUrl = process.env.LETTA_BASE_URL,
  apiKey = process.env.LETTA_API_KEY,
} = {}) {
  if (!/^agent-[0-9a-f-]+$/.test(agentId || "")) {
    throw new Error("A valid Letta agent ID is required for MemFS bootstrap.");
  }
  if (!baseUrl?.startsWith("https://") || !apiKey) {
    throw new Error("LETTA_BASE_URL (HTTPS) and LETTA_API_KEY are required for MemFS bootstrap.");
  }

  const memoryDir = join(lettaDir, "agents", agentId, "memory");
  const remote = `${baseUrl.replace(/\/$/, "")}/v1/git/${agentId}/state.git`;
  const basicAuth = Buffer.from(`letta:${apiKey}`).toString("base64");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicAuth}`,
  };
  const runGit = (args) => {
    const result = spawnSync("git", args, {
      encoding: "utf8",
      timeout: 60_000,
      env: gitEnv,
    });
    if (result.status !== 0 || result.error) {
      // Never log git's raw output: it may contain authentication headers.
      throw new Error(`MemFS git ${args[0]} failed (status ${result.status ?? "unknown"}).`);
    }
    return result.stdout.trim();
  };

  if (existsSync(memoryDir)) {
    const root = runGit(["-C", memoryDir, "rev-parse", "--show-toplevel"]);
    if (resolve(root) !== resolve(memoryDir)) {
      throw new Error("MemFS path is not the expected repository root; refusing to replace it.");
    }
    if (runGit(["-C", memoryDir, "status", "--porcelain"])) {
      throw new Error("MemFS has local changes; refusing to pull over them.");
    }
    runGit(["-C", memoryDir, "pull", "--ff-only"]);
    console.log(`[lincoln] MemFS current for ${agentId}`);
  } else {
    mkdirSync(join(lettaDir, "agents"), { recursive: true });
    runGit(["clone", remote, memoryDir]);
    console.log(`[lincoln] Restored MemFS for ${agentId}`);
  }

  return memoryDir;
}

export function prepareRuntime(options = {}) {
  verifyRuntimeDependencies();
  const memoryDir = prepareAgentMemory(options);
  installBundledExtensions(options);
  return memoryDir;
}
