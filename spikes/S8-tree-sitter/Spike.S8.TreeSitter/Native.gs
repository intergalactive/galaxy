package Spike.S8.TreeSitter

import System.Runtime.InteropServices

// lib/include/tree_sitter/api.h: TSNode and TSTreeCursor contain inline
// uint32_t context arrays. C bool is one byte, not a Win32 BOOL.
@StructLayout(LayoutKind.Sequential)
internal struct TSNode {
    public var Context0 uint32
    public var Context1 uint32
    public var Context2 uint32
    public var Context3 uint32
    public var Id nint
    public var Tree nint
}

@StructLayout(LayoutKind.Sequential)
internal struct TSTreeCursor {
    public var Tree nint
    public var Id nint
    public var Context0 uint32
    public var Context1 uint32
    public var Context2 uint32
}

internal shared class Native {
    internal const TSInputEncodingUTF16LE int32 = 1

    @LibraryImport("s8_tree_sitter", EntryPoint: "tree_sitter_bash")
    internal func Bash() nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "tree_sitter_powershell")
    internal func PowerShell() nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_language_symbol_count")
    internal func SymbolCount(language nint) uint32;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_language_symbol_name")
    internal func SymbolName(language nint, symbol uint16) nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_parser_new")
    internal func ParserNew() nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_parser_set_language")
    internal func SetLanguage(parser nint, language nint) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_parser_delete")
    internal func ParserDelete(parser nint);

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_parser_parse_string_encoding", StringMarshalling: StringMarshalling.Utf16)
    internal func Parse(parser nint, oldTree nint, source string, byteLength uint32, encoding int32) nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_delete")
    internal func TreeDelete(tree nint);

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_root_node")
    internal func Root(tree nint) TSNode;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_new")
    internal func CursorNew(node TSNode) TSTreeCursor;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_delete")
    internal func CursorDelete(ref cursor TSTreeCursor);

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_current_node")
    internal func Current(ref cursor TSTreeCursor) TSNode;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_goto_first_child")
    internal func FirstChild(ref cursor TSTreeCursor) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_goto_next_sibling")
    internal func NextSibling(ref cursor TSTreeCursor) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_tree_cursor_goto_parent")
    internal func Parent(ref cursor TSTreeCursor) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_type")
    internal func Kind(node TSNode) nint;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_is_named")
    internal func IsNamed(node TSNode) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_is_error")
    internal func IsError(node TSNode) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_is_missing")
    internal func IsMissing(node TSNode) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_has_error")
    internal func HasError(node TSNode) uint8;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_start_byte")
    internal func StartByte(node TSNode) uint32;

    @LibraryImport("s8_tree_sitter", EntryPoint: "ts_node_end_byte")
    internal func EndByte(node TSNode) uint32;

    @LibraryImport("s8_tree_sitter", EntryPoint: "s8_live_blocks")
    internal func LiveBlocks() int32;
}
