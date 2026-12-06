import { PRIVATE_KEY_MARKER_MAX_LENGTH, redactPrivateKeyBlocks, redactSecrets } from '@ensem/shared';

const MAX_STREAM_LINE_CHARS = 16_384;

export class StreamRedactionBuffer {
  readonly #onChunk: (safeChunk: string) => void;
  #line = '';
  #privateKeyOpen = false;
  #discardingLine = false;

  constructor(onChunk: (safeChunk: string) => void) {
    this.#onChunk = onChunk;
  }

  push(text: string, flushRest = false): void {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      const end = newline === -1 ? text.length : newline + 1;
      this.#append(text.slice(start, end));
      if (newline !== -1) this.#finishLine();
      start = end;
    }
    if (flushRest) this.#finishLine();
  }

  #append(text: string): void {
    const combined = this.#line + text;
    if (!this.#discardingLine && combined.length <= MAX_STREAM_LINE_CHARS) {
      this.#line = combined;
      return;
    }
    // A truncated line loses the context needed to recognize its credentials.
    // Keep just enough overlap to track a private-key marker crossing the boundary.
    if (!this.#discardingLine) this.#onChunk('[REDACTED] (oversized output line truncated)\n');
    this.#discardingLine = true;
    this.#privateKeyOpen = redactPrivateKeyBlocks(combined, this.#privateKeyOpen).open;
    this.#line = combined.slice(-PRIVATE_KEY_MARKER_MAX_LENGTH);
  }

  #finishLine(): void {
    if (!this.#discardingLine && this.#line) {
      const result = redactPrivateKeyBlocks(this.#line, this.#privateKeyOpen);
      this.#privateKeyOpen = result.open;
      if (result.text) this.#onChunk(redactSecrets(result.text));
    }
    this.#discardingLine = false;
    this.#line = '';
  }
}

export class BoundedTextBuffer {
  readonly #maxChars: number;
  readonly #headChars: number;
  readonly #tailChars: number;
  readonly #label: string;
  #raw = '';
  #head = '';
  #tail = '';
  #totalChars = 0;
  #overflowed = false;

  constructor(opts: { maxChars: number; headChars: number; tailChars: number; label: string }) {
    this.#maxChars = opts.maxChars;
    this.#headChars = opts.headChars;
    this.#tailChars = opts.tailChars;
    this.#label = opts.label;
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.#totalChars += chunk.length;
    if (!this.#overflowed) {
      if (this.#raw.length + chunk.length <= this.#maxChars) {
        this.#raw += chunk;
        return;
      }
      const combined = this.#raw + chunk;
      this.#head = combined.slice(0, this.#headChars);
      this.#tail =
        this.#tailChars > 0
          ? combined.slice(Math.max(0, combined.length - this.#tailChars))
          : '';
      this.#raw = '';
      this.#overflowed = true;
      return;
    }
    if (this.#tailChars <= 0) return;
    if (chunk.length >= this.#tailChars) {
      this.#tail = chunk.slice(chunk.length - this.#tailChars);
    } else {
      const merged = this.#tail + chunk;
      this.#tail =
        merged.length > this.#tailChars ? merged.slice(merged.length - this.#tailChars) : merged;
    }
  }

  toString(): string {
    if (!this.#overflowed) return this.#raw;
    const head = this.#head.slice(0, this.#head.lastIndexOf('\n') + 1);
    const firstTailBreak = this.#tail.indexOf('\n');
    const tail = firstTailBreak < 0 ? '' : this.#tail.slice(firstTailBreak + 1);
    const omitted = Math.max(0, this.#totalChars - head.length - tail.length);
    return [
      head,
      `\n...[${this.#label} truncated: omitted ${omitted} chars]...\n`,
      tail,
    ].join('');
  }
}
