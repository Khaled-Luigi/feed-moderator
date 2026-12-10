# Project notes

Feed Filter is a Manifest V3 Chrome extension that reads Facebook feed posts and adds an explanation card. Its evaluation is an automated estimate, not a definitive fact-check or a probability that a claim is true.

The source-checking path uses Gemini with Google Search grounding. Source links shown by the card come from the API's grounding metadata. A numeric source-support score is withheld when the evidence is insufficient; the score, when present, measures source support and not truth probability.

Automatic source checks are opt-in and limited to posts with visible evidence that they are public. The extension skips posts that appear to have a limited audience. The Gemini key is stored locally by the extension and sent to Google when used. Google Search grounding can require a billing-enabled account and is subject to account-specific limits and costs.

This version has not been tested on a real Facebook feed while logged in. See the [README](../README.md) for implementation and development details.
