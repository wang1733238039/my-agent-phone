package com.agenthub.android

internal const val MY_AGENT_PHONE_RELEASES_URL =
    "https://api.github.com/repos/wang1733238039/my-agent-phone/releases?per_page=10"

internal fun parseAppUpdateVersion(value: String): List<Int>? {
    val match = Regex("""(?:^|[^0-9])(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$""")
        .find(value.trim()) ?: return null
    return match.groupValues.drop(1).take(3).map { it.toIntOrNull() ?: return null }
}

private fun compareAppUpdateVersions(left: List<Int>, right: List<Int>): Int =
    (0..2).firstOrNull { index -> left[index] != right[index] }
        ?.let { index -> left[index].compareTo(right[index]) }
        ?: 0

/**
 * GitHub orders its releases by release creation time, which may differ from the semantic version
 * order. Scan every compatible candidate before deciding that no update is available.
 */
internal fun selectNewestAppUpdate(
    candidates: Iterable<AppUpdateInfo>,
    currentVersionName: String,
    currentVersionCode: Int,
): AppUpdateInfo? {
    val currentVersion = parseAppUpdateVersion(currentVersionName) ?: return null
    val eligible = candidates.mapNotNull { candidate ->
        val version = parseAppUpdateVersion(candidate.versionName) ?: return@mapNotNull null
        val comparison = compareAppUpdateVersions(version, currentVersion)
        if (comparison > 0 || comparison == 0 && candidate.versionCode > currentVersionCode) {
            candidate to version
        } else {
            null
        }
    }
    return eligible.maxWithOrNull { left, right ->
        compareAppUpdateVersions(left.second, right.second)
            .takeIf { it != 0 }
            ?: left.first.versionCode.compareTo(right.first.versionCode)
    }?.first
}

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
