#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeHash } from '../lib/codehash.mjs';

console.log(codeHash(process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')));
