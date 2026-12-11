---
"@jsnb/output-view": patch
---

The packed viewer's source maps no longer name or carry the bundled @jsnb/core and @jsnb/tokens sources: prepack swaps in maps with the private sources and their segments removed, postpack restores the worktree's maps, so in-place debugging and the contract checks keep their real in-repo paths and text while the tarball holds none. Viewer segments keep their exact generated columns and original positions, including on lines shared with private code.
