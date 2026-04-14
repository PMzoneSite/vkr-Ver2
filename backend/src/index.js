import express from "express";
import Docker from "dockerode";
import { nanoid } from "nanoid";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3000);
const ASSIGNMENTS_REPO_PATH = process.env.ASSIGNMENTS_REPO_PATH || "/data/assignments-repo";
const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT || "/data/workspaces";
const DOCKER_NETWORK = process.env.DOCKER_NETWORK || "appnet";
const IDE_BASE_IMAGE_PREFIX = process.env.IDE_BASE_IMAGE_PREFIX || "diplom-ide-";
const IDE_INTERNAL_PORT = Number(process.env.IDE_INTERNAL_PORT || 3000);

const docker = new Docker({ socketPath: "/var/run/docker.sock" });

const app = express();
app.use(express.json({ limit: "1mb" }));

function safeName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
}

async function pathExists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function ensureSeedAssignmentsRepo() {
  const gitDir = path.join(ASSIGNMENTS_REPO_PATH, ".git");
  if (await pathExists(gitDir)) return;

  await fs.mkdir(ASSIGNMENTS_REPO_PATH, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: ASSIGNMENTS_REPO_PATH });
  await fs.writeFile(
    path.join(ASSIGNMENTS_REPO_PATH, "README.md"),
    "# Assignments repo (seed)\n\nЭто сидовый репозиторий с заданиями.\n"
  );

  const aDir = path.join(ASSIGNMENTS_REPO_PATH, "assignments", "hello");
  await fs.mkdir(aDir, { recursive: true });
  await fs.writeFile(
    path.join(aDir, "meta.json"),
    JSON.stringify(
      {
        id: "hello",
        title: "Hello, containers",
        description: "Проверка: редактирование и запуск кода в контейнере."
      },
      null,
      2
    )
  );
  await fs.writeFile(
    path.join(aDir, "README.md"),
    "## Задание\n\nНапишите программу, которая печатает приветствие.\n"
  );
  await fs.mkdir(path.join(aDir, "templates", "python"), { recursive: true });
  await fs.writeFile(
    path.join(aDir, "templates", "python", "main.py"),
    'print("Hello from Python in container")\n'
  );
  await fs.mkdir(path.join(aDir, "templates", "cpp"), { recursive: true });
  await fs.writeFile(
    path.join(aDir, "templates", "cpp", "main.cpp"),
    '#include <iostream>\n\nint main() {\n  std::cout << "Hello from C++ in container\\n";\n  return 0;\n}\n'
  );

  await execFileAsync("git", ["add", "-A"], { cwd: ASSIGNMENTS_REPO_PATH });
  await execFileAsync(
    "git",
    ["-c", "user.name=seed", "-c", "user.email=seed@example.local", "commit", "-m", "seed: add hello assignment"],
    { cwd: ASSIGNMENTS_REPO_PATH }
  );
}

async function listAssignments() {
  const dir = path.join(ASSIGNMENTS_REPO_PATH, "assignments");
  if (!(await pathExists(dir))) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const metaPath = path.join(dir, e.name, "meta.json");
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
      out.push({
        id: meta.id || e.name,
        title: meta.title || e.name,
        description: meta.description || ""
      });
    } catch {
      out.push({ id: e.name, title: e.name, description: "" });
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

async function copyDirContents(srcDir, dstDir) {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const e of entries) {
    const src = path.join(srcDir, e.name);
    const dst = path.join(dstDir, e.name);
    if (e.isDirectory()) {
      await fs.mkdir(dst, { recursive: true });
      await copyDirContents(src, dst);
    } else if (e.isSymbolicLink()) {
      // avoid following links from template repo in prototype
      continue;
    } else if (e.isFile()) {
      await fs.copyFile(src, dst);
    }
  }
}

async function materializeWorkspace({ workspaceId, assignmentId, language }) {
  const wsDir = path.join(WORKSPACES_ROOT, workspaceId);
  await fs.mkdir(wsDir, { recursive: true });

  // Clone centralized repo shallowly into a temp dir, then copy only assignment template.
  const tmpDir = path.join(wsDir, "_tmp_repo");
  await fs.rm(tmpDir, { recursive: true, force: true });
  await execFileAsync("git", ["clone", "--depth", "1", ASSIGNMENTS_REPO_PATH, tmpDir]);

  const templateSrc = path.join(tmpDir, "assignments", assignmentId, "templates", language);
  if (!(await pathExists(templateSrc))) {
    throw new Error(`Template not found for assignment=${assignmentId} language=${language}`);
  }

  // Copy template into workspace root
  await copyDirContents(templateSrc, wsDir);
  await fs.writeFile(
    path.join(wsDir, ".workspace.json"),
    JSON.stringify({ assignmentId, language, createdAt: new Date().toISOString() }, null, 2)
  );

  await fs.rm(tmpDir, { recursive: true, force: true });
  return wsDir;
}

async function ensureIdeContainer({ workspaceId, language }) {
  const image = `${IDE_BASE_IMAGE_PREFIX}${language}:latest`;
  const name = `ide-${workspaceId}`;
  const wsDir = path.join(WORKSPACES_ROOT, workspaceId);

  // If container exists, return it.
  const existing = await docker.listContainers({ all: true, filters: { name: [name] } });
  if (existing.length > 0) {
    const c = docker.getContainer(existing[0].Id);
    const info = await c.inspect();
    if (!info.State.Running) await c.start();
    const hostPort = info?.NetworkSettings?.Ports?.[`${IDE_INTERNAL_PORT}/tcp`]?.[0]?.HostPort;
    return { name, image, hostPort };
  }

  // Create and start container
  const container = await docker.createContainer({
    name,
    Image: image,
    Env: [
      // OpenVSCode server
      "OPENVSCODE_SERVER_ROOT=/home/openvscode/.openvscode-server"
    ],
    HostConfig: {
      Binds: [`${wsDir}:/workspace`],
      PortBindings: {
        [`${IDE_INTERNAL_PORT}/tcp`]: [{ HostPort: "" }]
      }
    },
    WorkingDir: "/workspace",
    ExposedPorts: {
      [`${IDE_INTERNAL_PORT}/tcp`]: {}
    },
    NetworkingConfig: {
      EndpointsConfig: {
        [DOCKER_NETWORK]: {}
      }
    }
  });

  await container.start();
  const info = await container.inspect();
  const hostPort = info?.NetworkSettings?.Ports?.[`${IDE_INTERNAL_PORT}/tcp`]?.[0]?.HostPort;
  return { name, image, hostPort };
}

app.get("/health", async (_req, res) => {
  res.json({ ok: true });
});

app.get("/assignments", async (_req, res) => {
  await ensureSeedAssignmentsRepo();
  const assignments = await listAssignments();
  res.json({ assignments });
});

app.post("/workspaces", async (req, res) => {
  await ensureSeedAssignmentsRepo();

  const student = safeName(req.body?.student || "student");
  const assignmentId = safeName(req.body?.assignmentId);
  const language = safeName(req.body?.language);

  if (!assignmentId) return res.status(400).json({ error: "assignmentId is required" });
  if (!["python", "cpp"].includes(language)) return res.status(400).json({ error: "language must be python|cpp" });

  const workspaceId = `${student}-${assignmentId}-${language}-${nanoid(6)}`;

  try {
    await materializeWorkspace({ workspaceId, assignmentId, language });
    const ide = await ensureIdeContainer({ workspaceId, language });
    if (!ide.hostPort) throw new Error("Failed to determine published IDE port");

    res.json({
      workspaceId,
      ideUrl: `http://localhost:${ide.hostPort}/?folder=/workspace`,
      message: `IDE поднята в контейнере для ${language}.`
    });
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`backend listening on :${PORT}`);
});

