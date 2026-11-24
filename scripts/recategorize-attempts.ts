/**
 * Re-applies two error-label fixes to attempts.csv files written by earlier runs:
 *  1. "test_timeout" was assigned when a Vitest stack frame such as "runWithTimeout" appeared;
 *  2. a test suite that failed to load because the generated module threw was labelled
 *     "Infrastructure" instead of "Test".
 * Only rows affected by these two rules are changed; the original file is kept as attempts.orig.csv.
 *
 * Usage: npx tsx scripts/recategorize-attempts.ts [resultsRoot=./results] [datasetRoot=./dataset]
 */
import { copyFile, readFile, readdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { discoverComponentJobs } from '../src/index';
import { categorizeError } from '../src/pipeline/errorCategory';
import { mentionsGeneratedModule, type FailureStage } from '../src/pipeline/RefactorPipeline';

function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                quoted = false;
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            quoted = true;
        } else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\n') {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }
    if (field !== '' || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

function escapeCsv(value: string): string {
    return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

async function exists(file: string): Promise<boolean> {
    try {
        await access(file);
        return true;
    } catch {
        return false;
    }
}

async function main(): Promise<void> {
    const resultsRoot = path.resolve(process.argv[2] ?? './results');
    const datasetRoot = path.resolve(process.argv[3] ?? './dataset');
    const jobs = await discoverComponentJobs(datasetRoot, resultsRoot);
    const generatedName = new Map(jobs.map((job) => [job.name, path.basename(job.generatedPath)]));

    for (const entry of await readdir(resultsRoot, { withFileTypes: true })) {
        const csvPath = path.join(resultsRoot, entry.name, 'attempts.csv');
        if (!entry.isDirectory() || !(await exists(csvPath))) {
            continue;
        }
        const [header, ...rows] = parseCsv(await readFile(csvPath, 'utf8'));
        const col = (name: string) => header.indexOf(name);
        const [cComp, cAttempt, cStage, cCat, cMsg] = [
            col('component'), col('attempt'), col('failure_stage'), col('error_category'), col('error_message'),
        ];
        let changed = 0;
        for (const row of rows) {
            const stage = row[cStage] as FailureStage;
            const category = row[cCat];
            const message = row[cMsg];
            const generated = generatedName.get(row[cComp]) ?? '';
            const loadFailure = stage === 'Infrastructure' &&
                category !== 'legacy_contract_failed' &&
                mentionsGeneratedModule([message], generated);
            const falseTimeout = category === 'test_timeout';
            if (!loadFailure && !falseTimeout) {
                continue;
            }
            const newStage: FailureStage = loadFailure ? 'Test' : stage;
            const newCategory = categorizeError(newStage, message);
            if (newStage !== stage || newCategory !== category) {
                console.log(`${entry.name} ${row[cComp]} #${row[cAttempt]}: ${stage}/${category} -> ${newStage}/${newCategory}`);
                row[cStage] = newStage;
                row[cCat] = newCategory;
                changed++;
            }
        }
        if (changed === 0) {
            console.log(`${entry.name}: no changes`);
            continue;
        }
        const backup = path.join(resultsRoot, entry.name, 'attempts.orig.csv');
        if (!(await exists(backup))) {
            await copyFile(csvPath, backup);
        }
        const body = [header, ...rows].map((r) => r.map(escapeCsv).join(',')).join('\n');
        await writeFile(csvPath, `${body}\n`, 'utf8');
        console.log(`${entry.name}: ${changed} row(s) updated, original kept as attempts.orig.csv`);
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
