package cli

// dariLogo is Dari's bridge mark, the bridge alone without its circle, in
// Braille dots. It is fitted from the logo for cells twice as tall as wide,
// with each hanger on a whole column so they come out even.
var dariLogo = []string{
	"       ⢀⣤⣶⣿⣿⣿⣿⣷⣦⣄⡀",
	"      ⣴⣿⣿⠉⣿ ⣿ ⣭⠻⣿⣿⣦⡀",
	"    ⢀⣾⣿⠁⣿ ⣿ ⣿ ⣿ ⠈⠻⣿⣿⣦⡀",
	"   ⢠⣿⠋⣿ ⣿ ⣿ ⣿ ⣿   ⠙⣿⣿⣿⣦⣀⣀⣀⣤⣤⣤⣤",
	"⢀⣀⣀⣿⣁⣤⣿⣤⣿⣤⣿⣶⣿⣶⣿⣿⣿⣿⣿⡌⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿",
	"  ⡾⠁                ⠈⢿⣿⣿⣿⣆",
	" ⠘⠁                  ⠈⢿⣿⣿⣿⣷⡀",
}

// dariLogoWidth is the mark's width in cells.
func dariLogoWidth() int {
	width := 0
	for _, line := range dariLogo {
		width = max(width, len([]rune(line)))
	}
	return width
}
