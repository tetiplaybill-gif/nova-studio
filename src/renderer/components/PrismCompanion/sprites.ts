/**
 * NOVA's own pixel companions, drawn on a 12 × 12 grid. Each character in a row is one pixel;
 * '-' is empty. Colours come from the palette so the sprites follow the chosen accent.
 */
export type CompanionId = 'spark' | 'orbit' | 'comet'

export interface Sprite {
  rows: readonly string[]
  /** Pixels that close on a blink. */
  eyes: string
  palette: Record<string, string>
}

const INK = 'light-dark(#1f2433, #101218)'

export const SPRITES: Record<CompanionId, Sprite> = {
  spark: {
    rows: [
      '-----AA-----',
      '-----AA-----',
      '----ABBA----',
      '---ABBBBA---',
      'AAABBBBBBAAA',
      '-ABBEBBEBBA-',
      '--ABBBBBBA--',
      '---ABMMBA---',
      '---ABBBBA---',
      '----ABBA----',
      '-----AA-----',
      '-----AA-----'
    ],
    eyes: 'E',
    palette: {
      A: 'var(--prism-accent, #9aacf5)',
      B: 'color-mix(in srgb, var(--prism-accent, #9aacf5) 35%, #fff8e6)',
      E: INK,
      M: 'color-mix(in srgb, var(--prism-accent, #9aacf5) 60%, #1f2433)'
    }
  },
  orbit: {
    rows: [
      '------------',
      '------------',
      '----OOOO----',
      '--OOPPPPOO--',
      '-OPPPPPPPPO-',
      '-OPPEPPEPPO-',
      'RRRRRRRRRRRR',
      '-OPPPMMPPPO-',
      '-OPPPPPPPPO-',
      '--OOPPPPOO--',
      '----OOOO----',
      '------------'
    ],
    eyes: 'E',
    palette: {
      O: 'light-dark(#7d87ab, #6e799e)',
      P: 'light-dark(#dfe5f8, #c9d3f2)',
      R: 'var(--prism-accent, #9aacf5)',
      E: INK,
      M: 'light-dark(#9aa3c4, #8792b8)'
    }
  },
  comet: {
    rows: [
      '------------',
      '------CCCC--',
      '-----CDDDDC-',
      'T---CDEDDEDC',
      '-TT-CDDDDDDC',
      '--TTCDDMMDDC',
      '---TTCDDDDC-',
      '-----CCCC---',
      '------F--F--',
      '------------',
      '------------',
      '------------'
    ],
    eyes: 'E',
    palette: {
      C: 'light-dark(#c7783a, #d98a48)',
      D: 'light-dark(#ffe2b3, #ffd59a)',
      T: 'var(--prism-accent, #9aacf5)',
      E: INK,
      M: 'light-dark(#c7783a, #d98a48)',
      F: 'light-dark(#c7783a, #d98a48)'
    }
  }
}
