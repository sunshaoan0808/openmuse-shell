import { mkdir, readFile, writeFile, rename, unlink, readdir, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentService } from "./service.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 仓库自带的种子技能（只读）：apps/server/src/engine → 仓库根
const SKILLS_SEED_DIR = join(__dirname, "../../../../skills/seed");

/** 技能目录跟着 dataDir 走（默认 .openmuse），不要写死在源码旁边。 */
export function skillsRoot(dataDir: string): string {
  return join(dataDir, "skills");
}

const SKILL_NAME_REGEX = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MAX_SKILL_SIZE = 20 * 1024; // 20KB

export interface SkillFrontmatter {
  name: string;
  description: string;
  triggers?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  triggers?: string;
}

export interface SkillFull extends SkillSummary {
  content: string; // frontmatter 之后的正文
}

export function validateName(name: string): void {
  if (!SKILL_NAME_REGEX.test(name)) {
    throw new Error(`Invalid skill name: ${name}. Must match ^[a-z0-9][a-z0-9-]{0,40}$`);
  }
}

export function parseFrontmatter(markdown: string): { frontmatter: SkillFrontmatter; body: string } {
  const lines = markdown.split("\n");
  if (lines[0] !== "---") {
    throw new Error("Skill file must start with --- frontmatter");
  }
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    throw new Error("Frontmatter not closed with ---");
  }
  const frontmatterText = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n").trimStart();

  const frontmatter: Partial<SkillFrontmatter> = {};
  for (const line of frontmatterText.split("\n")) {
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) continue;
    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    if (key === "name") frontmatter.name = value;
    else if (key === "description") frontmatter.description = value;
    else if (key === "triggers") frontmatter.triggers = value;
  }

  if (!frontmatter.name || !frontmatter.description) {
    throw new Error("Frontmatter must contain name and description");
  }

  return { frontmatter: frontmatter as SkillFrontmatter, body };
}

async function ensureSkillsDir(dataDir: string): Promise<void> {
  await mkdir(skillsRoot(dataDir), { recursive: true });
}

async function copySeedSkills(dataDir: string): Promise<void> {
  await ensureSkillsDir(dataDir);
  try {
    const seedEntries = await readdir(SKILLS_SEED_DIR, { withFileTypes: true });
    for (const entry of seedEntries) {
      if (!entry.isDirectory()) continue;
      const seedSkillPath = join(SKILLS_SEED_DIR, entry.name, "SKILL.md");
      const targetSkillPath = join(skillsRoot(dataDir), entry.name, "SKILL.md");
      try {
        await stat(targetSkillPath);
        // 已存在，跳过
      } catch {
        // 不存在，复制
        const content = await readFile(seedSkillPath, "utf-8");
        await mkdir(dirname(targetSkillPath), { recursive: true });
        await writeFile(targetSkillPath, content, "utf-8");
      }
    }
  } catch {
    // 种子目录不存在，忽略
  }
}

export async function listSkills(dataDir: string): Promise<SkillSummary[]> {
  await copySeedSkills(dataDir);
  await ensureSkillsDir(dataDir);
  const entries = await readdir(skillsRoot(dataDir), { withFileTypes: true });
  const skills: SkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(skillsRoot(dataDir), entry.name, "SKILL.md");
    try {
      const content = await readFile(skillPath, "utf-8");
      const { frontmatter } = parseFrontmatter(content);
      skills.push({
        name: frontmatter.name,
        description: frontmatter.description,
        triggers: frontmatter.triggers,
      });
    } catch {
      // 读取失败，跳过
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export async function readSkill(dataDir: string, name: string): Promise<SkillFull> {
  validateName(name);
  await copySeedSkills(dataDir);
  const skillPath = join(skillsRoot(dataDir), name, "SKILL.md");
  const content = await readFile(skillPath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(content);
  if (frontmatter.name !== name) {
    throw new Error(`Skill name mismatch: frontmatter says ${frontmatter.name}, expected ${name}`);
  }
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    triggers: frontmatter.triggers,
    content: body,
  };
}

export async function writeSkill(
  dataDir: string,
  name: string,
  markdown: string,
): Promise<void> {
  validateName(name);
  if (Buffer.byteLength(markdown, "utf-8") > MAX_SKILL_SIZE) {
    throw new Error(`Skill size exceeds 20KB limit`);
  }
  const { frontmatter } = parseFrontmatter(markdown);
  if (frontmatter.name !== name) {
    throw new Error(`Skill name mismatch: frontmatter says ${frontmatter.name}, expected ${name}`);
  }
  await ensureSkillsDir(dataDir);
  const skillDir = join(skillsRoot(dataDir), name);
  const skillPath = join(skillDir, "SKILL.md");
  const tmpPath = `${skillPath}.tmp`;
  await mkdir(skillDir, { recursive: true });
  await writeFile(tmpPath, markdown, "utf-8");
  await rename(tmpPath, skillPath);
}

export async function deleteSkill(dataDir: string, name: string): Promise<void> {
  validateName(name);
  const skillPath = join(skillsRoot(dataDir), name, "SKILL.md");
  try {
    await unlink(skillPath);
    // 尝试删除空目录
    try {
      await import("node:fs/promises").then((fs) => fs.rmdir(join(skillsRoot(dataDir), name)));
    } catch {
      // 目录不为空或不存在，忽略
    }
  } catch {
    // 文件不存在，忽略（幂等）
  }
}

export function buildSkillIndex(skills: SkillSummary[]): string {
  if (skills.length === 0) return "";
  const parts = skills.map((s) => `${s.name}（${s.description}）`);
  return `可用技能：${parts.join("；")}`;
}