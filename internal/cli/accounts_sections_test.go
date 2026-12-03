package cli

import (
	"slices"
	"testing"
)

func TestAccountsPageListsLocalThenCloudUnderOneHeadingEach(t *testing.T) {
	cloud := subscriptionCredential{Name: "GO", OAuthProvider: opencodeGoSubscription.id, place: placeDari}
	localClaude := subscriptionCredential{Name: "CLAUDE", OAuthProvider: claudeSubscription.id, place: placeComputer}
	localCodex := subscriptionCredential{Name: "CODEX", OAuthProvider: codexSubscription.id, place: placeComputer}
	subscriptions := []subscriptionCredential{cloud, localClaude, localCodex}

	page := accountsPage{hosted: true}
	page.sortBySection(subscriptions)

	var names, headings []string
	for i, subscription := range subscriptions {
		names = append(names, subscription.Name)
		headings = append(headings, page.sectionHeading(subscriptions, i))
	}
	if got, want := names, []string{"CLAUDE", "CODEX", "GO"}; !slices.Equal(got, want) {
		t.Errorf("order = %v, want %v", got, want)
	}
	if got, want := headings, []string{"Local", "", "Cloud"}; !slices.Equal(got, want) {
		t.Errorf("headings = %v, want %v", got, want)
	}
}

func TestLocalGatewayPageIsOneLocalSection(t *testing.T) {
	subscriptions := []subscriptionCredential{{Name: "CLAUDE"}, {Name: "CODEX"}}
	page := accountsPage{gw: &gatewayConfig{local: true}}
	page.sortBySection(subscriptions)
	if got := page.sectionHeading(subscriptions, 0) + "|" + page.sectionHeading(subscriptions, 1); got != "Local|" {
		t.Errorf("headings = %q, want Local then none", got)
	}
}

func TestSelfHostedGatewayPageHasNoPlaces(t *testing.T) {
	subscriptions := []subscriptionCredential{{Name: "CLAUDE"}, {Name: "CODEX"}}
	page := accountsPage{gw: &gatewayConfig{}}
	page.sortBySection(subscriptions)
	if got := page.sectionHeading(subscriptions, 0) + "|" + page.sectionHeading(subscriptions, 1); got != "Subscriptions|" {
		t.Errorf("headings = %q, want Subscriptions then none", got)
	}
}
