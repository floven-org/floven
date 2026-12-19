import { generateClients } from "../../src/codegen/index.js";

const outDir = process.argv[2];
if (!outDir) throw new Error("Pass an output directory");

await generateClients([{
  name: "search",
  retention: { production: 7 },
  events: {
    search_indexed: {
      tags: { kind: "array", item: { kind: "token", pattern: "[a-z]+", max: 6 }, maxItems: 2 },
      ranks: { kind: "array", item: { kind: "int", min: 1, max: 10 } },
      sources: { kind: "array", item: { kind: "enum", values: ["manual", "auto"] } },
      flags: { kind: "array", item: { kind: "boolean" }, optional: true },
    },
    search_completed: {
      hasResults: { kind: "boolean" },
      count: { kind: "int", min: 0, max: 10 },
      source: { kind: "enum", values: ["manual", "auto"], optional: true },
      bucket: { kind: "token", pattern: "^[a-z]{1,6}$", max: 6, optional: true },
    },
  },
}], { outDir, target: "all" });
