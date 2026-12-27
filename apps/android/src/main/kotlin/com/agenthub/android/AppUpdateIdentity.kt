package com.agenthub.android

internal const val MY_AGENT_PHONE_RELEASES_URL =
    "https://api.github.com/repos/wang1733238039/my-agent-phone/releases?per_page=10"

/** Release metadata separates the legacy update from personal installation identities. */
internal fun updateReleaseMatchesApplication(
    body: String,
    applicationId: String,
    requireDeclaredApplicationId: Boolean,
): Boolean {
    val declarations = Regex("""(?im)^\s*codex-mobile-application-id\s*:\s*(\S+)\s*$""")
        .findAll(body).map { it.groupValues[1] }.toList()
    return if (declarations.isEmpty()) !requireDeclaredApplicationId
    else declarations.size == 1 && declarations.single() == applicationId
}
