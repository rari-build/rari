//! Benchmarks for the parsing work done when the runtime loads a module.
//!
//! Each one parses from source text, because that is what a module load pays for.

use divan::{Bencher, black_box};
use rari_ast::{
    EmitOptions, ImportsNotUsedAsValues, MediaType, ModuleSpecifier, ParseParams, SourceMapOption,
    TranspileModuleOptions, TranspileOptions, TypeStripOptions, oxc::allocator::Allocator,
};

fn main() {
    divan::main();
}

const TSX_PAGE: &str = r#"
import type { PageProps } from 'rari'
import { Suspense } from 'react'
import { Price } from '../components/Price'
import { getProduct, type Product } from '../lib/products'

interface ReviewListProps {
  readonly productId: string
  limit?: number
}

async function ReviewList({ productId, limit = 10 }: ReviewListProps) {
  const response = await fetch(`https://api.example.com/reviews/${productId}?limit=${limit}`)
  const reviews = (await response.json()) as Array<{ id: string; author: string; body: string }>
  return (
    <ul className="reviews">
      {reviews.map(review => (
        <li key={review.id}>
          <strong>{review.author}</strong>
          <p>{review.body}</p>
        </li>
      ))}
    </ul>
  )
}

export default async function ProductPage({ params }: PageProps<{ id: string }>) {
  const product: Product | undefined = await getProduct(params.id)
  if (!product) return <h1>Not found</h1>
  const { name, price, tags = [], ...details } = product
  return (
    <main>
      <h1>{name}</h1>
      <Price amount={price!} currency="CAD" />
      {tags.length > 0 && <p>{tags.join(', ')}</p>}
      <dl {...details} />
      <Suspense fallback={<p>Loading reviews…</p>}>
        <ReviewList productId={params.id} />
      </Suspense>
    </main>
  )
}
"#;

const TS_MODULE: &str = r"
import type { Pool, QueryResult } from './pool'
import { createHash } from 'node:crypto'

export type Row = Record<string, unknown>

export interface StoreOptions<T extends Row = Row> {
  table: string
  parse?: (row: Row) => T
}

export class Store<T extends Row = Row> implements AsyncDisposable {
  private readonly cache: Map<string, T> = new Map<string, T>()
  declare readonly brand: 'store'

  readonly pool: Pool
  protected options: StoreOptions<T>

  constructor(pool: Pool, options: StoreOptions<T>) {
    this.pool = pool
    this.options = options
  }

  public async get(id: string): Promise<T | undefined> {
    const key = this.keyFor(id)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const result: QueryResult = await this.pool.query(this.options.table, id)
    const row = result.rows[0] as Row | undefined
    if (!row) return undefined
    const value = this.options.parse ? this.options.parse(row) : (row as T)
    this.cache.set(key, value!)
    return value
  }

  private keyFor(id: string): string {
    return createHash('sha256').update(`${this.options.table}:${id}`).digest('hex')
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.cache.clear()
  }
}
";

const CJS_MODULE: &str = r"
'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
Object.defineProperty(exports, 'version', {
  enumerable: true,
  get: function () { return version_1.version; }
});
const version_1 = require('./version');
const helpers = require('./helpers');

function parse(input, options) {
  const settings = Object.assign({ strict: true }, options);
  const tokens = [];
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === ' ' && !settings.strict) continue;
    tokens.push({ index, char, kind: helpers.classify(char) });
  }
  return tokens;
}

exports.parse = parse;
exports.stringify = function stringify(tokens) {
  return tokens.map(token => token.char).join('');
};
exports.default = parse;
module.exports.helpers = helpers;
Object.keys(helpers).forEach(function (key) {
  if (key === 'default' || key === '__esModule') return;
  exports[key] = helpers[key];
});
";

fn params(name: &str, source: &str, media_type: MediaType) -> ParseParams {
    ParseParams {
        specifier: specifier(name),
        text: source.into(),
        media_type,
        capture_tokens: false,
        scope_analysis: false,
        maybe_source_type: None,
    }
}

#[expect(clippy::expect_used, reason = "The benchmark names are valid URLs")]
fn specifier(name: &str) -> ModuleSpecifier {
    ModuleSpecifier::parse(&format!("file:///app/{name}")).expect("benchmark URL")
}

#[expect(clippy::expect_used, reason = "A fixture that stops compiling must fail the benchmark")]
fn transpile(params: ParseParams) -> String {
    let allocator = Allocator::default();
    let mut parsed = rari_ast::parse_module(&allocator, params).expect("fixture should parse");
    parsed
        .transpile(
            &allocator,
            &TranspileOptions {
                imports_not_used_as_values: ImportsNotUsedAsValues::Remove,
                ..Default::default()
            },
            &TranspileModuleOptions::default(),
            &EmitOptions {
                source_map: SourceMapOption::None,
                ascii_only: true,
                ..Default::default()
            },
        )
        .expect("fixture should transpile")
        .text
}

#[divan::bench]
fn transpile_tsx_page(bencher: Bencher) {
    bencher
        .with_inputs(|| params("page.tsx", TSX_PAGE, MediaType::Tsx))
        .bench_values(|params| transpile(black_box(params)));
}

#[divan::bench]
fn transpile_ts_module(bencher: Bencher) {
    bencher
        .with_inputs(|| params("store.ts", TS_MODULE, MediaType::TypeScript))
        .bench_values(|params| transpile(black_box(params)));
}

#[divan::bench]
#[expect(clippy::expect_used, reason = "A fixture that stops compiling must fail the benchmark")]
fn strip_types(bencher: Bencher) {
    bencher.bench(|| {
        rari_ast::type_strip(black_box(TS_MODULE), &TypeStripOptions { module: None })
            .expect("fixture should strip")
    });
}

#[divan::bench]
#[expect(clippy::expect_used, reason = "A fixture that stops compiling must fail the benchmark")]
fn analyze_cjs_exports(bencher: Bencher) {
    bencher.with_inputs(|| params("index.cjs", CJS_MODULE, MediaType::Cjs)).bench_values(
        |params| {
            let allocator = Allocator::default();
            let analysis = rari_ast::parse_program(&allocator, black_box(params))
                .expect("fixture should parse")
                .analyze_cjs();
            assert!(analysis.exports.iter().any(|name| name == "stringify"));
            analysis
        },
    );
}
