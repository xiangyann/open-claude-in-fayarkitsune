# How it compares

[← README](../README.md)

## With Claude in Chrome

| | Claude in Chrome (official) | Claude MCP in Fayar kitsune |
|---|---|---|
| **Domain blocklist** | 58 blocked domains across 11 categories | None built in: navigate anywhere. You can block sites yourself, by category or one by one (off by default) |
| **Browser** | Chrome and Edge only | Firefox |
| **Source code** | Closed source | Open source (MIT) |
| **Tools** | Its MCP tools | Most of the same (saved shortcuts and switching browsers aren't available), plus: showing you a tab, sharing your own tabs, handing them over and back, answering page dialogs, waiting for a page, handing a step to you (a CAPTCHA, a password), flows you record and play back, a headless Firefox if you allow it, a log of what the extension did, and settings such as human-like input |
| **Automation method** | Chrome DevTools Protocol (CDP) | Firefox WebExtension APIs |

### Blocked domains in the official extension

| Category | Blocked sites |
|----------|--------------|
| Banking | Chase, BofA, Wells Fargo, Citibank |
| Investing/Brokerage | Schwab, Fidelity, Robinhood, E-Trade, Wealthfront, Betterment |
| Payments/Transfers | PayPal, Venmo, Cash App, Zelle, Stripe, Square, Wise, Western Union, MoneyGram, Adyen, Checkout.com |
| BNPL | Klarna, Affirm, Afterpay |
| Neobanks/Fintech | SoFi, Chime, Mercury, Brex, Ramp |
| Crypto | Coinbase, Binance, Kraken, MetaMask |
| Gambling | DraftKings, FanDuel, Bet365, Bovada, PokerStars, BetMGM, Caesars |
| Dating | Tinder, Bumble, Hinge, Match, OKCupid |
| Adult | Pornhub, XVideos, XNXX |
| News/Media | NYT, WSJ, Barron's, MarketWatch, Bloomberg, Reuters, Economist, Wired, Vogue |
| Social Media | Reddit |

Claude MCP in Fayar kitsune has **none of these restrictions**.

## With the original Open Claude in Firefox

This project started as a fork of [beto621/open-claude-in-firefox](https://github.com/beto621/open-claude-in-firefox) 1.0.0. Since then:

| | Open Claude in Firefox 1.0.0 | Claude MCP in Fayar kitsune 2.x |
|---|---|---|
| **Setup** | A native messaging host: run `install.sh`, or on Windows write a wrapper script, a JSON manifest and a registry key, then restart Firefox | Nothing to register: the extension connects to the MCP server on a fixed local port. Claude Desktop installs the server from one `.mcpb` file |
| **Releases** | Installed from the source folder, or an `.xpi` where one is provided | Signed releases that Firefox updates by itself |
| **Claude's tabs** | A separate MCP window | A **Claude** tab group, in a window of its own; tabs Claude's pages open join it |
| **Your own tabs** | Only tabs in the MCP window | Share the tabs you choose, take them back, or hand them over to Claude's window; the rest stay off limits |
| **Tools** | 18, five of them placeholders (`upload_image`, `gif_creator`, the two shortcut tools, `switch_browser`) | 31: also several calls in one (`browser_batch`), closing and showing tabs, sharing and handover, page dialogs, uploading files you approve, waiting for a page (`wait_for`), handing a step to you (`request_user_action`), recorded flows (`record_profile`), headless browsing you allow (`headless_browser`), a debug log and settings. `upload_image` and `gif_creator` work; `switch_browser` is still a placeholder, and the shortcut tools are gone |
| **Screenshots** | Switch to the tab first | Background tabs without switching, sized so click coordinates match on HiDPI screens and zoomed pages |
| **Firefox** | 109 or later | 153 or later |

Also new:
- **Page dialogs:** an `alert()`, `confirm()` or `prompt()` is answered and reported to Claude, instead of leaving the page frozen.
- **Human-like input** if you want it: a curved mouse path at a human pace, and a typing rhythm.
- **Interrupted calls:** a call sent again after a reconnect isn't run twice, and calls stop at their deadline, when you cancel them, or when their Claude session quits.
- **Privacy:** tokens, passwords and session values are hidden from what Claude gets back, as far as they can be recognized, and file uploads need your yes.
- **More options:** a screenshot can skip an unchanged image, `read_page` can return only what changed, `get_page_text` can scroll through pages that only show what's on screen, and `navigate` can wait for the page to stop loading data.
- **GIF recordings** and **batches** of calls.
- **Container add-ons:** a tab Facebook Container reopens in its container stays Claude's tab.
