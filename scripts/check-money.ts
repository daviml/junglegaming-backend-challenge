/**
 * Guardrail estático contra violação da Restrição Inviolável #1:
 * "Não usar number, float ou double para dinheiro."
 *
 * Varre `src/` buscando conversões de ponto flutuante perigosas (`parseFloat`,
 * `Number.parseFloat`) ou propriedades monetárias tipadas como `number`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SRC_DIR = join(ROOT, "src");

const FORBIDDEN_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\bparseFloat\s*\(/g,
    reason: "Proibido usar parseFloat() na base de código financeira.",
  },
  {
    pattern: /\bNumber\.parseFloat\s*\(/g,
    reason: "Proibido usar Number.parseFloat() na base de código financeira.",
  },
  {
    pattern: /\b(amount|balance|balanceBefore|balanceAfter|initialBalance|storedBalance|calculatedBalance|difference)\s*\??:\s*number\b/g,
    reason: "Propriedade monetária nunca pode ser tipada como `number`.",
  },
];

function walkTsFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      files.push(...walkTsFiles(fullPath));
    } else if (entry.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

const violations: string[] = [];

for (const file of walkTsFiles(SRC_DIR)) {
  const content = readFileSync(file, "utf8");
  const lines = content.split("\n");
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    for (const rule of FORBIDDEN_PATTERNS) {
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(line)) {
        violations.push(`${relative(ROOT, file)}:${idx + 1} -> ${rule.reason}\n    ${trimmed}`);
      }
    }
  });
}

if (violations.length > 0) {
  console.error("❌ Falha no guardrail monetário (check:money):\n");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log("✅ check:money aprovado — zero uso de float/number em caminhos monetários.");
