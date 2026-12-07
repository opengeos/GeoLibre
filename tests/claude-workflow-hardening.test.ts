import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

function readWorkflow(name: string): string {
  return readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8");
}

describe("Claude workflow hardening", () => {
  it("claude-code-review hides PR instruction files, checks symlinks, denies sensitive paths, and checks summary output", () => {
    const workflow = readWorkflow("claude-code-review.yml");

    // Ensure checkout hardening runs before Claude Code starts.
    const hardenIdx = workflow.indexOf("name: Harden PR checkout context");
    const runClaudeIdx = workflow.indexOf("uses: anthropics/claude-code-action");
    assert.ok(
      hardenIdx > 0 && runClaudeIdx > hardenIdx,
      "Harden PR checkout context must run before Claude",
    );

    // Reject symlinks escaping the checkout or entering .git before running Claude.
    assert.match(workflow, /find \. -path \.\/\.git -prune -o -type l -print0/);
    assert.match(workflow, /realpath -m --/);

    // Move PR-supplied instruction files aside and load CLAUDE.md from the base ref.
    assert.match(workflow, /AGENTS\.md/);
    assert.match(workflow, /\.mcp\.json/);
    assert.match(workflow, /contents\/CLAUDE\.md/);

    // Explicitly disallow sensitive system and credential paths in Claude's tools.
    assert.match(workflow, /--disallowedTools/);
    assert.match(workflow, /Read\(\/\/proc\/\*\*\)/);
    assert.match(workflow, /Read\(\/\/sys\/\*\*\)/);
    assert.match(workflow, /Read\(~\/\.claude\/\*\*\)/);
    assert.match(workflow, /Grep\(\/\/proc\/\*\*\)/);

    // Check summary output for tokens before posting a PR comment.
    assert.match(workflow, /grep -qaF -- "\$CLAUDE_TOKEN" "\$summary_file"/);
  });

  it("claude.yml pins claude-code-action by commit SHA and does not trigger on issues assigned", () => {
    const workflow = readWorkflow("claude.yml");

    assert.match(
      workflow,
      /uses:\s+anthropics\/claude-code-action@[0-9a-f]{40}\b/,
      "claude.yml must pin anthropics/claude-code-action to a full 40-char commit SHA",
    );

    const issuesBlock = workflow.match(/issues:\s*\n\s*types:\s*\[([^\]]+)\]/);
    assert.ok(issuesBlock, "expected issues trigger block in claude.yml");
    assert.ok(
      !issuesBlock[1].includes("assigned"),
      "claude.yml must not trigger on issues: assigned",
    );
  });
});
