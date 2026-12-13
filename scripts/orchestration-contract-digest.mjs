#!/usr/bin/env node
// Offline only. The operator reviews the file and installs the digest separately.
import fs from "node:fs";
import { runContractV1Schema } from "../packages/cuttlefish/dist/src/orchestration/contracts/schema.js";
import { canonicalizeRunContract } from "../packages/cuttlefish/dist/src/orchestration/contracts/canonicalize.js";

if (process.argv.length !== 3) throw Error("Expected one contract JSON file");
const contract = runContractV1Schema.parse(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
console.log(canonicalizeRunContract(contract));
