export function isTestPath(filePath: string): boolean {
  const normalized = filePath.replace(/^[ab]\//, "");
  const parts = normalized.split(/[/\\]/);
  const fileName = parts[parts.length - 1] ?? "";

  for (const part of parts) {
    if (part === "test" || part === "tests" || part === "__tests__") {
      return true;
    }
  }
  return fileName.includes(".test.") || fileName.includes(".spec.");
}

function parsePathsFromSectionHeader(headerLine: string): string[] {
  const paths: string[] = [];
  const parts = headerLine.split(" ");
  for (const part of parts) {
    if (part.startsWith("a/") || part.startsWith("b/")) {
      paths.push(part);
    }
  }
  return paths;
}

interface SectionLines {
  changedLines: string[];
  nonTestLines: string[];
}

function extractDiffSections(diff: string): SectionLines {
  const changedLines: string[] = [];
  const nonTestLines: string[] = [];

  if (!diff.includes("diff --git ")) {
    for (const line of diff.split("\n")) {
      nonTestLines.push(line);
      if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++ ") && !line.startsWith("--- ")) {
        changedLines.push(line);
      }
    }
    return { changedLines, nonTestLines };
  }

  const rawSections = diff.split(/^(?=diff --git )/m);
  for (const section of rawSections) {
    const lines = section.split("\n");
    const headerLine = lines[0] ?? "";
    const paths = parsePathsFromSectionHeader(headerLine);
    if (paths.length > 0 && paths.every((p) => isTestPath(p))) {
      continue;
    }

    for (const line of lines) {
      nonTestLines.push(line);
      if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++ ") && !line.startsWith("--- ")) {
        changedLines.push(line);
      }
    }
  }

  return { changedLines, nonTestLines };
}

export function assessRisk(diff: string): string[] {
  const { changedLines, nonTestLines } = extractDiffSections(diff);
  const changed = changedLines.join("\n");
  const flags: string[] = [];

  if (/fee|price|\brate\b|commission/i.test(changed) || /\b0\.\d+/.test(changed)) {
    flags.push("confirm pricing rules");
  }
  if (/createCipheriv|createDecipheriv/.test(changed)) {
    flags.push("review encryption format and compatibility");
  }
  if (changed.includes("createHash(")) {
    flags.push("check digest compatibility");
  }
  if (changedLines.some((line) => line.includes("http://") || line.includes("https://"))) {
    flags.push("confirm endpoint change");
  }
  if (changed.includes("https://") && nonTestLines.some((line) => !line.startsWith("-") && line.includes("rejectUnauthorized: false"))) {
    flags.push("TLS verification disabled");
  }

  return flags;
}
