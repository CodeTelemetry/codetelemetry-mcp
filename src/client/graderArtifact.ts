// Local IaC authoring only. Never load a project, run a build, or persist keys.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Format = "auto" | "terraform" | "pulumi";
const SKIP = new Set([".git", "node_modules", "vendor", "dist", "build", "target", ".terraform", ".pulumi", ".venv", "venv"]);

export const terraformArtifactName = "codetelemetry-grader.tf";
export const legacyTerraformArtifactName = "codetelemetry-grader.tf.json";

// HCL accepts JSON object/tuple syntax. Escape templates and the two JSON
// control escapes HCL does not recognize, at the string boundary.
function hclString(value: string): string {
  const escaped = value.replaceAll("${", () => "$${").replaceAll("%{", "%%{");
  return JSON.stringify(escaped).replace(/\\(?:["\\/bfnrt]|u[0-9a-f]{4})/gi, token =>
    token === "\\b" ? "\\u0008" : token === "\\f" ? "\\u000c" : token);
}

function hclValue(value: unknown, indent: string): string {
  if (typeof value === "string") return hclString(value);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const nested = indent + "  ";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map(item => nested + hclValue(item, nested));
    return "[\n" + items.join(",\n") + "\n" + indent + "]";
  }

  const fields = Object.entries(value).map(([key, item]) => ({
    key: /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ? key : hclString(key),
    value: hclValue(item, nested),
  }));
  if (fields.length === 0) return "{}";

  // Match terraform fmt: align adjacent single-line assignments.
  const lines: string[] = [];
  for (let start = 0; start < fields.length;) {
    let end = start;
    while (end < fields.length && !fields[end]!.value.includes("\n")) end++;
    if (end === start) end++;
    const group = fields.slice(start, end);
    const width = Math.max(...group.map(field => field.key.length));
    for (const field of group) lines.push(nested + field.key.padEnd(width) + " = " + field.value);
    start = end;
  }
  return "{\n" + lines.join("\n") + "\n" + indent + "}";
}

export function terraformGraderText(features: string, checks: unknown[]): string {
  return `locals {
  codetelemetry_grader_requested_features = ${hclString(features)}
}

resource "codetelemetry_grader_config" "instructions" {
  checks_json = jsonencode(${hclValue(checks, "  ")})
}
`;
}

function pulumiGraderText(features: string, checks: unknown[]): string {
  // YAML flow syntax keeps check objects editable. Pulumi serializes the
  // sequence at evaluation time so indentation never inflates provider input.
  const yamlSafe = (json: string) => json.replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const flow = yamlSafe(JSON.stringify(checks, null, 2)).replaceAll("$", () => "$$");
  return `name: codetelemetry-grader
runtime: yaml
description: ${yamlSafe(JSON.stringify(features))}
packages:
  codetelemetry:
    source: terraform-provider
    version: "1.5.0"
    parameters: ["./bin/terraform-provider-codetelemetry"]
resources:
  grader:
    type: codetelemetry:index/graderConfig:GraderConfig
    properties:
      checksJson:
        fn::secret:
          fn::toJSON:
${flow.split("\n").map(line => "            " + line).join("\n")}
`;
}

export function writeGraderArtifact(options: { repositoryPath: string; format?: Format; features: string; checks: unknown[] }) {
  const root = fs.realpathSync(options.repositoryPath);
  if (!fs.statSync(root).isDirectory() || root === os.homedir() || root === path.parse(root).root) throw new Error("Choose a project directory for the artifact.");
  let entries = 0;
  let truncated = false;
  const detected = new Set<string>();
  const evidence: string[] = [];
  const walk = (directory: string, depth: number) => {
    const handle = fs.opendirSync(directory);
    const children: fs.Dirent[] = [];
    try {
      let entry: fs.Dirent | null;
      while ((entry = handle.readSync()) !== null) {
        if (++entries > 4000) { truncated = true; break; }
        children.push(entry);
      }
    } finally { handle.closeSync(); }
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isFile()) {
        const format = /\.tf(?:\.json)?$/.test(entry.name) ? "terraform" : /^Pulumi\.ya?ml$/.test(entry.name) ? "pulumi" : undefined;
        if (format) { detected.add(format); if (evidence.length < 20) evidence.push(path.relative(root, file)); }
      } else if (entry.isDirectory() && !entry.name.startsWith(".")) {
        if (depth >= 5) truncated = true;
        else if (entries <= 4000) walk(file, depth + 1);
      }
      if (entries > 4000) break;
    }
  };
  const requested = options.format ?? "auto";
  if (requested === "auto") walk(root, 0);
  // An incomplete or mixed scan cannot justify silently choosing one tool.
  if (requested === "auto" && (detected.size !== 1 || truncated)) throw new Error("IaC context is absent, mixed, or incomplete. Set format to terraform or pulumi, or choose a narrower repositoryPath.");
  const format = requested === "auto" ? [...detected][0]! : requested;
  const relative = format === "terraform" ? terraformArtifactName : "codetelemetry-grader.pulumi.yaml";
  const text = format === "terraform" ? terraformGraderText(options.features, options.checks) : pulumiGraderText(options.features, options.checks);
  if (/\b(?:cot_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) throw new Error("Remove credential-shaped values from features and checks before writing an artifact.");
  if (Buffer.byteLength(text) > 128 * 1024) throw new Error("Artifact exceeds 128 KiB; select fewer checks.");
  // Hold an opened directory while creating a single fixed leaf. On Linux the
  // fd-relative path also prevents parent rename/symlink races. Other hosts
  // verify the canonical parent and never follow or overwrite a target link.
  const directory = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const destination = process.platform === "linux" ? `/proc/self/fd/${directory}/${relative}` : path.join(root, relative);
    if (fs.realpathSync(root) !== root) throw new Error("Repository path changed; retry.");
    if (format === "terraform" && fs.lstatSync(path.join(path.dirname(destination), legacyTerraformArtifactName), { throwIfNoEntry: false })) {
      throw Object.assign(new Error("Legacy Terraform artifact already exists."), { code: "EEXIST" });
    }
    const fd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
  } finally { fs.closeSync(directory); }
  return { path: path.join(root, relative), format, evidence,
    nextSteps: format === "terraform"
      ? "Use the CodeTelemetry/codetelemetry-iac provider with the repository workspace binding, then review terraform plan. The resource owns only the listed check ids. The locals retain requested focus; the dashboard API preserves its existing requestedFeatures."
      : "Move this file to a separate directory as Pulumi.yaml, build the codetelemetry-providers binary at ./bin/terraform-provider-codetelemetry in that directory, then run pulumi install and pulumi preview. The resource owns only the listed check ids. The program description retains requested focus; the dashboard API preserves its existing requestedFeatures.",
    note: "No commands ran and nothing was published. The organization-capable CodeTelemetry/codetelemetry-iac provider reads the repository workspace binding or CODETELEMETRY_WORKSPACE without a pasted JWT for Grader changes. Legacy management-token configuration remains supported. This artifact contains no credentials. Use MCP publish_grader_config to publish draft changes separately when requested." };
}
