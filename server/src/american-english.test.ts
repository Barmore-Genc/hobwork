// Shown text is American English, in the server's messages, the web UI, the
// packages hobs use and the push relay. A lowercase single word such as
// 'cancelled' is a code value hobs read, and stays.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, test } from 'vitest'

const root = join(import.meta.dirname, '..', '..')
const british =
  /\b(favourite|colour|grey|organis|recognis|customis|minimis|maximis|optimis|synchronis|authoris|summaris|categoris|prioritis|personalis|initialis|finalis|apologis|realis|analyse|catalogue|centre|metre|litre|fibre|theatre|behaviour|neighbour|flavour|favour|honour|odour|vapour|humour|labour|rumour|licence|defence|offence|practise|programme|cheque|cancelled|cancelling|labelled|labelling|travelled|modelled|signalled|fuelled|dialled|jewellery|aluminium|mould|tyre|plough|sceptical|whilst|amongst|learnt|burnt|spelt|artefact|judgement|enrol\b|fulfil\b|skilful|ageing|storey|draught|kerb|cosy|tick\b|untick)/i
// String literals, and text between JSX tags.
const shown = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|>[^<>{}=()]+</g

function britishWords(source: string): string[] {
  return source
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*|\{\/\*)/.test(line))
    .flatMap((line) => line.match(shown) ?? [])
    .filter((text) => !/^.[a-z0-9_.-]*.$/.test(text) && british.test(text))
}

function sources(folder: string): string[] {
  return readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(ts|tsx|rs)$/.test(file) && !/\.test\.|node_modules/.test(file))
    .map((file) => join(root, folder, file))
}

test('shown text is American English', () => {
  const files = ['server/src', 'web/src', 'packages/sdk/src', 'relay/src'].flatMap(sources)
  expect(files.length).toBeGreaterThan(100)
  const found = files.flatMap((file) => britishWords(readFileSync(file, 'utf8')).map((text) => `${relative(root, file)}: ${text}`))
  expect(found).toEqual([])
  expect(britishWords("throw new Error('Favourite colour')")).toEqual(["'Favourite colour'"])
  expect(britishWords("if (reason === 'cancelled') return")).toEqual([])
})
