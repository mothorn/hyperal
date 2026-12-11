// Made by scripts/make-banner.ts from brand/asterow-mark.svg. Don't edit it: change the mark, then run the script.
//
// wide
//     ▄███▄
//    ██▀▀██
//    █▀  █▀
//   ██  ██
//     _###_
//    ##""##
//    #"  #"
//   ##  ##
//
// small
//   ▄██
//   █ █
//   _##
//   # #

// Rows of the mark in half blocks, and the same rows in ASCII for terminals that show only that.
export interface BannerArt {
  readonly unicode: readonly string[]
  readonly ascii: readonly string[]
}

export const BANNER: { readonly wide: BannerArt; readonly small: BannerArt } = {
  wide: { unicode: ["  ▄███▄", " ██▀▀██", " █▀  █▀", "██  ██ "], ascii: ["  _###_", " ##\"\"##", " #\"  #\"", "##  ## "] },
  small: { unicode: ["▄██", "█ █"], ascii: ["_##", "# #"] },
}
