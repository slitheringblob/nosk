// Three-way merge of text files, line by line. Used when a note was edited in nosk and,
// meanwhile, someone (usually Obsidian) pushed a different version of it. The merge itself is
// nosk's Blood core (core/merge.blood).
import { blobSha, matchLines as coreMatchLines, merge3 as coreMerge3 } from './core.js';

/** Matching lines between `a` and `b` as an array: match[i] = index in b of a[i], or -1. */
export const matchLines = (a, b) => coreMatchLines(a, b);

/**
 * Merge `ours` and `theirs`, both edited from `base`. Returns { text, conflicts }:
 * non-overlapping changes from both sides are combined; where both sides changed the same lines
 * differently, ours is kept and `conflicts` counts how often that happened.
 */
export const merge3 = (base, ours, theirs) => coreMerge3(String(base), String(ours), String(theirs));

/** The sha git gives a file with this content ("blob <bytes>\0<content>", SHA-1). Accepts text or binary. */
export async function gitBlobSha(content) {
    const body =
        content instanceof Uint8Array
            ? content
            : content instanceof ArrayBuffer
              ? new Uint8Array(content)
              : ArrayBuffer.isView(content)
                ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
                : String(content ?? '');
    return blobSha(body);
}
