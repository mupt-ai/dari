"""Copy proposals: what followed an earlier match of the context's tail."""

import unittest

from dari_engine.engines.inkling.copy import Copy

MARKER, NEWLINE, SLASH, N = (
    900,
    10,
    92,
    110,
)  # A tool call, "\n", and its JSON form "\\", "n".


def escape(tokens):
    return [
        t for token in tokens for t in ((SLASH, N) if token == NEWLINE else (token,))
    ]


class CopyTest(unittest.TestCase):
    def test_continues_the_latest_long_match(self):
        file = list(range(100, 140))
        context = [*file, 1, 2, 3, *file[:12]]
        self.assertEqual(Copy().propose(context, file[12], 5), file[13:18])
        # Fewer matching tokens than MATCH are a coincidence.
        self.assertEqual(Copy().propose([*file, 1, 2, *file[8:12]], file[12], 5), [])

    def test_a_tool_call_copies_the_json_form(self):
        line = list(range(100, 112))
        file = [*line, NEWLINE, *range(200, 212), NEWLINE, 300]
        copy = Copy(MARKER, escape)
        # The response opens a tool call and echoes the file's first line.
        self.assertEqual(copy.propose([*file, 1], 2, 4), [])
        opening = [*file, 1, 2, MARKER, *line]
        # The file's next token is a newline; inside the call it is escaped.
        self.assertEqual(copy.propose(opening, SLASH, 4), [N, 200, 201, 202])
        # Outside a tool call the context is copied as it reads.
        text = [*file, 1, 2, 3, *line[:11]]
        self.assertEqual(
            Copy(MARKER, escape).propose(text, line[11], 3), [NEWLINE, 200, 201]
        )
        # A call the prompt already shows does not switch a text response over.
        shown = [MARKER, 5, 6, *file, 1, 2, 3, *line[:11]]
        self.assertEqual(
            Copy(MARKER, escape).propose(shown, line[11], 3), [NEWLINE, 200, 201]
        )


if __name__ == "__main__":
    unittest.main()
