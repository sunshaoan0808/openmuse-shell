import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, describe, before, after } from "node:test";
import { listSkills, readSkill, writeSkill, deleteSkill, buildSkillIndex, parseFrontmatter, validateName } from "../apps/server/src/engine/skills.ts";

let TEST_DIR = "";

describe("skills", () => {
  let testDataDir: string;
  let originalSkillsDataDir: string;

  before(async () => {
    // Create a temporary data directory for testing
    testDataDir = await mkdtemp(join(tmpdir(), "openmuse-skills-test-"));
    // We'll monkey-patch the SKILLS_DATA_DIR by setting an env var or using a different approach
    // For now, we'll use the actual functions but with a test owner
  });

  after(async () => {
    // Cleanup
    await rm(testDataDir, { recursive: true, force: true });
  });

  describe("validateName", () => {
    test("valid names pass", () => {
      assert.doesNotThrow(() => validateName("docx-report"));
      assert.doesNotThrow(() => validateName("xlsx-formula"));
      assert.doesNotThrow(() => validateName("pdf-table"));
      assert.doesNotThrow(() => validateName("a"));
      assert.doesNotThrow(() => validateName("a-b"));
      assert.doesNotThrow(() => validateName("a1"));
      assert.doesNotThrow(() => validateName("skill-name-with-many-parts"));
    });

    test("invalid names throw", () => {
      assert.throws(() => validateName(""), /Invalid skill name/);
      assert.throws(() => validateName("Docx-Report"), /Invalid skill name/); // uppercase
      assert.throws(() => validateName("-docx"), /Invalid skill name/); // starts with dash
      assert.throws(() => validateName("docx_"), /Invalid skill name/); // underscore
      assert.throws(() => validateName("docx.report"), /Invalid skill name/); // dot
      assert.throws(() => validateName("a".repeat(42)), /Invalid skill name/); // too long
    });
  });

  describe("parseFrontmatter", () => {
    test("parses valid frontmatter", () => {
      const md = `---\nname: test-skill\ndescription: Test description\ntriggers: test, trigger\n---\n\nBody content here`;
      const { frontmatter, body } = parseFrontmatter(md);
      assert.equal(frontmatter.name, "test-skill");
      assert.equal(frontmatter.description, "Test description");
      assert.equal(frontmatter.triggers, "test, trigger");
      assert.equal(body, "Body content here");
    });

    test("throws on missing frontmatter", () => {
      assert.throws(() => parseFrontmatter("no frontmatter"), /must start with ---/);
    });

    test("throws on unclosed frontmatter", () => {
      assert.throws(() => parseFrontmatter("---\nname: test\nno close"), /not closed/);
    });

    test("throws on missing name or description", () => {
      assert.throws(() => parseFrontmatter("---\nname: test\n---\nbody"), /must contain name and description/);
      assert.throws(() => parseFrontmatter("---\ndescription: test\n---\nbody"), /must contain name and description/);
    });
  });

  describe("buildSkillIndex", () => {
    test("returns empty string for empty array", () => {
      assert.equal(buildSkillIndex([]), "");
    });

    test("formats skills correctly", () => {
      const skills = [
        { name: "docx-report", description: "Word 报告", triggers: "docx, word" },
        { name: "xlsx-formula", description: "Excel 公式", triggers: "xlsx, excel" },
      ];
      const index = buildSkillIndex(skills);
      assert.equal(index, "可用技能：docx-report（Word 报告）；xlsx-formula（Excel 公式）");
    });
  });

  describe("writeSkill -> listSkills -> readSkill -> overwrite -> deleteSkill", () => {
    test("full lifecycle", async () => {
      const markdown = `---\nname: test-skill\ndescription: A test skill\ntriggers: test, skill\n---\n\n## Steps\n1. Do something\n2. Do another thing\n`;
      
      // Write
      await writeSkill(TEST_DIR, "test-skill", markdown);
      
      // List - should contain our skill
      const listed = await listSkills(TEST_DIR);
      assert.ok(listed.some(s => s.name === "test-skill"), "Skill should appear in list");
      const listedSkill = listed.find(s => s.name === "test-skill")!;
      assert.equal(listedSkill.description, "A test skill");
      assert.equal(listedSkill.triggers, "test, skill");
      
      // Read - should get full content
      const read = await readSkill(TEST_DIR, "test-skill");
      assert.equal(read.name, "test-skill");
      assert.equal(read.description, "A test skill");
      assert.equal(read.triggers, "test, skill");
      assert.ok(read.content.includes("## Steps"));
      assert.ok(read.content.includes("Do something"));
      
      // Overwrite (幂等)
      const newMarkdown = `---\nname: test-skill\ndescription: Updated description\ntriggers: updated\n---\n\n## New content\n`;
      await writeSkill(TEST_DIR, "test-skill", newMarkdown);
      
      const readAgain = await readSkill(TEST_DIR, "test-skill");
      assert.equal(readAgain.description, "Updated description");
      assert.equal(readAgain.triggers, "updated");
      assert.ok(readAgain.content.includes("New content"));
      
      // Delete
      await deleteSkill(TEST_DIR, "test-skill");
      
      const listedAfterDelete = await listSkills(TEST_DIR);
      assert.ok(!listedAfterDelete.some(s => s.name === "test-skill"), "Skill should be deleted");
      
      // Delete again (幂等) - should not throw
      await deleteSkill(TEST_DIR, "test-skill");
    });
  });

  describe("error cases", () => {
    test("invalid name throws on write", async () => {
      const markdown = `---\nname: Invalid_Name\ndescription: Test\n---\n\nBody`;
      await assert.rejects(
        writeSkill(TEST_DIR, "Invalid_Name", markdown),
        /Invalid skill name/
      );
    });

    test("name mismatch between param and frontmatter throws", async () => {
      const markdown = `---\nname: other-skill\ndescription: Test\n---\n\nBody`;
      await assert.rejects(
        writeSkill(TEST_DIR, "test-skill", markdown),
        /Skill name mismatch/
      );
    });

    test("over 20KB throws", async () => {
      const bigBody = "x".repeat(21 * 1024);
      const markdown = `---\nname: big-skill\ndescription: Big skill\n---\n\n${bigBody}`;
      await assert.rejects(
        writeSkill(TEST_DIR, "big-skill", markdown),
        /exceeds 20KB/
      );
    });

    test("read non-existent throws", async () => {
      await assert.rejects(
        readSkill(TEST_DIR, "non-existent"),
        /ENOENT|no such file/
      );
    });
  });

  describe("seed skills copied on first list", () => {
    test("seed skills appear in list", async () => {
      const skills = await listSkills(TEST_DIR);
      const names = skills.map(s => s.name);
      assert.ok(names.includes("docx-report"), "docx-report seed skill should exist");
      assert.ok(names.includes("xlsx-formula"), "xlsx-formula seed skill should exist");
      assert.ok(names.includes("pdf-table"), "pdf-table seed skill should exist");
    });

    test("seed skills have correct descriptions", async () => {
      const skills = await listSkills(TEST_DIR);
      const docx = skills.find(s => s.name === "docx-report")!;
      assert.ok(docx.description.includes("Word") || docx.description.includes("报告"));
      const xlsx = skills.find(s => s.name === "xlsx-formula")!;
      assert.ok(xlsx.description.includes("Excel") || xlsx.description.includes("公式"));
      const pdf = skills.find(s => s.name === "pdf-table")!;
      assert.ok(pdf.description.includes("PDF") || pdf.description.includes("表格"));
    });

    test("second list does not duplicate", async () => {
      const skills1 = await listSkills(TEST_DIR);
      const skills2 = await listSkills(TEST_DIR);
      assert.equal(skills1.length, skills2.length);
    });

    test("seed skill content is readable", async () => {
      const docx = await readSkill(TEST_DIR, "docx-report");
      assert.ok(docx.content.includes("步骤") || docx.content.includes("steps"));
      assert.ok(docx.content.includes("坑") || docx.content.includes("pitfall") || docx.content.includes("注意"));
    });
  });

  describe("prompt index only contains name and description", () => {
    test("buildSkillIndex does not include body content", () => {
      const skills = [
        { name: "docx-report", description: "Word 报告", triggers: "docx" },
        { name: "xlsx-formula", description: "Excel 公式", triggers: "xlsx" },
      ];
      const index = buildSkillIndex(skills);
      // Should only contain name and description, not body
      assert.ok(index.includes("docx-report"));
      assert.ok(index.includes("Word 报告"));
      assert.ok(index.includes("xlsx-formula"));
      assert.ok(index.includes("Excel 公式"));
      // Should not contain any body-like content
      assert.ok(!index.includes("步骤"));
      assert.ok(!index.includes("坑"));
      assert.ok(!index.includes("##"));
    });
  });
});