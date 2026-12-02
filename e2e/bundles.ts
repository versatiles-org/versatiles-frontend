import { createReadStream, existsSync } from 'fs';
import { createGunzip, createZstdDecompress } from 'zlib';
import { pipeline } from 'stream/promises';
import * as tar from 'tar';
import { resolve } from 'path';
import { expect } from 'vitest';

export const releaseDir = resolve(import.meta.dirname, '../release');

export interface FileEntry {
	name: string;
	size: number;
	linkTo?: string; // target of a hardlink entry
	verified?: boolean;
}

/**
 * Lists the entries of a .tar.gz or .tar.zst file in the release folder.
 */
export async function listTarFiles(filename: string): Promise<FileEntry[]> {
	const filePath = resolve(releaseDir, filename);

	// These tests read the built bundles at module scope, so a missing build otherwise fails
	// collection with a bare ENOENT naming a path inside release/ - which says nothing about the
	// build simply not having run. Deliberately an error rather than a skip: these tests are the
	// only check on what the bundles contain, and a skip would let a run report success without
	// having verified anything.
	if (!existsSync(filePath)) {
		throw Error(`Missing "${filename}" in ${releaseDir}. Run "npm run build" first to create the release bundles.`);
	}

	const files: FileEntry[] = [];
	const sizes = new Map<string, number>();
	await listTar(filePath, (entry) => {
		// A hardlink entry has no data of its own; count the size of the file it links to.
		const size = entry.type === 'Link' ? (sizes.get(entry.linkpath ?? '') ?? 0) : entry.size;
		sizes.set(entry.path, size);
		files.push({ name: entry.path, size, ...(entry.type === 'Link' && { linkTo: entry.linkpath }) });
	});
	return files.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Reads the content of one entry of a .tar.gz or .tar.zst file in the release folder, or null if
 * there is no such entry.
 */
export async function readTarFile(filename: string, name: string): Promise<Buffer | null> {
	let content: Buffer | null = null;
	await listTar(resolve(releaseDir, filename), async (entry) => {
		if (entry.path === name) content = Buffer.from(await entry.bytes());
	});
	return content;
}

/**
 * Calls onEntry with each entry of a .tar.gz or .tar.zst file. Decompresses by the file
 * extension rather than letting tar detect the format, so a bundle compressed with the wrong
 * format fails.
 */
async function listTar(filePath: string, onEntry: (entry: tar.ReadEntry) => void | Promise<void>): Promise<void> {
	await pipeline(
		createReadStream(filePath),
		filePath.endsWith('.zst') ? createZstdDecompress() : createGunzip(),
		async (source: AsyncIterable<Buffer>) => {
			// tar stops at the end-of-archive marker and closes its input. Closing the stream while
			// the padding behind the marker is unread fails the pipeline with an AbortError, so tar
			// gets an iterator it cannot close, and the rest is drained here.
			const iterator = source[Symbol.asyncIterator]();
			await tar.list({ input: { [Symbol.asyncIterator]: () => ({ next: () => iterator.next() }) }, onEntry });
			while (!(await iterator.next()).done);
		}
	);
}

interface Bundle {
	name: string;
	files: FileEntry[];
}

interface BundleFile {
	bundle: string;
	name: string;
}

export class Bundles {
	public readonly bundles: Bundle[];
	constructor(bundles: Bundle[]) {
		this.bundles = bundles;
	}
	bundleNames(): string[] {
		return this.bundles.map((b) => b.name);
	}
	withPrefix(prefix: string): PrefixedBundles {
		return new PrefixedBundles(
			this.bundles.map((b) => ({ name: b.name, files: b.files.filter((f) => f.name.startsWith(prefix)) })),
			prefix
		);
	}
	expectEmpty() {
		for (const bundle of this.bundles) {
			expect(
				bundle.files.filter((f) => !f.verified).map((f) => f.name),
				`Unverified files in bundle ${bundle.name}`
			).toStrictEqual([]);
		}
	}
}

class PrefixedBundles {
	private prefix: string;
	private bundles: Bundle[];
	constructor(bundles: Bundle[], prefix: string) {
		this.bundles = bundles;
		this.prefix = prefix;
	}
	private verify(cb: (file: string) => boolean): BundleFile[] {
		const found: BundleFile[] = [];
		for (const bundle of this.bundles) {
			bundle.files.forEach((file) => {
				if (!cb(file.name)) return;
				if (file.verified) return;
				file.verified = true;
				found.push({ bundle: bundle.name, name: file.name });
			});
		}
		return found;
	}
	rest(): Record<string, string[]> {
		const found = this.verify((f) => f.startsWith(this.prefix));
		const result: Record<string, string[]> = {};
		for (const { bundle, name } of found) {
			if (!result[bundle]) result[bundle] = [];
			result[bundle].push(name.slice(this.prefix.length));
		}
		for (const bundle in result) {
			result[bundle].sort();
		}
		return result;
	}
	file(filename: string): Record<string, boolean> | boolean {
		const filenameWithPrefix = this.prefix + filename;
		const result: Record<string, boolean> = {};
		for (const bundle of this.bundles) {
			let found = false;
			bundle.files.forEach((file) => {
				if (file.name !== filenameWithPrefix) return;
				if (file.verified) return;
				file.verified = true;
				found = true;
			});
			result[bundle.name] = found;
		}

		// if all bundles have the file, return true instead of an object
		if (Object.values(result).every((v) => v)) {
			return true;
		}

		// if no bundle has the file, return false instead of an object
		if (Object.values(result).every((v) => !v)) {
			return false;
		}

		// remove all bundles with false, as they are not relevant for the test
		for (const bundle in result) {
			if (!result[bundle]) delete result[bundle];
		}

		return result;
	}
	count(regex: RegExp): Record<string, number> | number {
		const found = this.verify((f) => f.startsWith(this.prefix) && regex.test(f.slice(this.prefix.length)));
		const counts: Record<string, number> = {};
		const bundleNames = this.bundles.map((b) => b.name);
		for (const bundle of bundleNames) counts[bundle] = 0;
		for (const { bundle } of found) counts[bundle]++;

		// if all counts are the same, return a single number instead of an object
		const anyCount = Object.values(counts)[0];
		if (Object.values(counts).every((c) => c === anyCount)) {
			return anyCount;
		}

		// remove all bundles with count 0, as they are not relevant for the test
		for (const bundle in counts) {
			if (counts[bundle] === 0) delete counts[bundle];
		}

		return counts;
	}
	sizes(regex: RegExp): Record<string, number> | number {
		const sizes: Record<string, number> = {};
		for (const bundle of this.bundles) {
			let size = 0;
			bundle.files.forEach((file) => {
				if (!file.name.startsWith(this.prefix)) return;
				const name = file.name.slice(this.prefix.length);
				if (!regex.test(name)) return;
				size += file.size;
			});
			sizes[bundle.name] = size;
		}

		// if all sizes are the same, return a single number instead of an object
		const anySize = Object.values(sizes)[0];
		if (Object.values(sizes).every((s) => s === anySize)) {
			return anySize;
		}

		// remove all bundles with size 0, as they are not relevant for the test
		for (const bundle in sizes) {
			if (sizes[bundle] === 0) delete sizes[bundle];
		}

		return sizes;
	}
}
