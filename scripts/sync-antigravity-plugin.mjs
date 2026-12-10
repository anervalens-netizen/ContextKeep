#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const syncSkills = args.includes("--sync-skills");
const targetIdx = args.indexOf("--target");
const targetDir =
  targetIdx !== -1 && args[targetIdx + 1]
    ? path.resolve(args[targetIdx + 1])
    : path.join(os.homedir(), ".gemini", "config", "plugins", "contextkeep");

const logoSrc = path.join(
  repoRoot,
  "brand",
  "contextkeep-logo-kit",
  "01_Vector",
  "contextkeep-ck-master.svg",
);
const logoDst = path.join(targetDir, "assets", "logo.svg");
const bundledSkillsDir = path.join(repoRoot, "plugins", "contextkeep-workflows", "skills");
const targetSkillsDir = path.join(targetDir, "skills");

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return fields;
}

function listSkillNames(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort();
}

const issues = [];

// 1. Check / sync logo
const expectedLogo = fs.readFileSync(logoSrc, "utf8").trimEnd() + "\n";
const actualLogo = fs.existsSync(logoDst) ? fs.readFileSync(logoDst, "utf8").trimEnd() + "\n" : null;
if (actualLogo !== expectedLogo) {
  if (checkOnly) {
    issues.push(`Logo drift: ${logoDst} does not match ${logoSrc}`);
  } else {
    fs.mkdirSync(path.dirname(logoDst), { recursive: true });
    fs.writeFileSync(logoDst, expectedLogo, "utf8");
    console.log(`Synced logo -> ${logoDst}`);
  }
}

// 2. Optionally sync bundled skills BEFORE evaluating inventory parity
const bundledNames = listSkillNames(bundledSkillsDir);
if (syncSkills && !checkOnly) {
  for (const skill of bundledNames) {
    const srcFile = path.join(bundledSkillsDir, skill, "SKILL.md");
    const dstFile = path.join(targetSkillsDir, skill, "SKILL.md");
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.writeFileSync(dstFile, fs.readFileSync(srcFile, "utf8"), "utf8");
    console.log(`Synced skill ${skill} -> ${dstFile}`);
  }
}

// 3. Check skill inventory and frontmatter parity
const targetNames = listSkillNames(targetSkillsDir);
if (JSON.stringify(bundledNames) !== JSON.stringify(targetNames)) {
  issues.push(
    `Skill inventory mismatch: bundled=[${bundledNames.join(", ")}] target=[${targetNames.join(", ")}]`,
  );
}

for (const skill of bundledNames) {
  const srcFile = path.join(bundledSkillsDir, skill, "SKILL.md");
  const dstFile = path.join(targetSkillsDir, skill, "SKILL.md");
  const srcContent = fs.readFileSync(srcFile, "utf8");
  if (!fs.existsSync(dstFile)) {
    issues.push(`Missing target skill: ${dstFile}`);
    continue;
  }
  const srcMeta = parseFrontmatter(srcContent);
  const dstMeta = parseFrontmatter(fs.readFileSync(dstFile, "utf8"));
  if (!srcMeta || !dstMeta) {
    issues.push(`Invalid frontmatter in skill ${skill}`);
  } else if (srcMeta.name !== dstMeta.name || srcMeta.description !== dstMeta.description) {
    issues.push(`Frontmatter drift in skill ${skill}`);
  }
}

if (issues.length > 0) {
  for (const issue of issues) console.error(`ERROR: ${issue}`);
  process.exit(1);
}

console.log(
  checkOnly
    ? `OK: ContextKeep Antigravity plugin at ${targetDir} matches bundled logo and ${bundledNames.length} skill contracts.`
    : `OK: Sync complete for ${targetDir}.`,
);
