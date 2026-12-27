package com.agenthub.android

import org.junit.Assert.*
import org.junit.Test

class AppUpdateIdentityTest {
    private val legacy = "com.easyai.agenthub.android.debug"
    private val personal = "com.codexmobile.personal.debug"
    private val legacyBody = "Candidate\n\ncodex-mobile-application-id: $legacy\n"
    private fun candidate(version: String, code: Int) = AppUpdateInfo(
        tag = "v$version",
        name = "My Agent Phone $version",
        assetUrl = "https://example.test/$version.apk",
        assetName = "app-$version.apk",
        size = 1L,
        versionName = version,
        versionCode = code,
    )

    @Test fun bothAppIdentitiesReadTheUnifiedProductReleaseFeed() {
        assertEquals(
            "https://api.github.com/repos/wang1733238039/my-agent-phone/releases?per_page=10",
            MY_AGENT_PHONE_RELEASES_URL,
        )
    }

    @Test fun legacyCandidateIsNotOfferedToPersonalApp() {
        assertFalse(updateReleaseMatchesApplication(legacyBody, personal, false))
        assertTrue(updateReleaseMatchesApplication(legacyBody, legacy, true))
    }

    @Test fun legacyAppRejectsUndeclaredPersonalReleases() {
        assertFalse(updateReleaseMatchesApplication("Personal release", legacy, true))
        assertTrue(updateReleaseMatchesApplication("Personal release", personal, false))
    }

    @Test fun declaredPersonalReleaseCannotUpdateLegacyApp() {
        val body = "codex-mobile-application-id: $personal"
        assertFalse(updateReleaseMatchesApplication(body, legacy, true))
        assertTrue(updateReleaseMatchesApplication(body, personal, false))
    }

    @Test fun ambiguousDeclarationsAreRejected() {
        assertFalse(updateReleaseMatchesApplication(legacyBody + legacyBody, legacy, true))
        assertFalse(updateReleaseMatchesApplication(
            legacyBody + "codex-mobile-application-id: $personal", personal, false,
        ))
    }

    @Test fun releaseVersionParsingAcceptsTagsAndNames() {
        assertEquals(listOf(0, 1, 3), parseAppUpdateVersion("v0.1.3-dev"))
        assertEquals(listOf(0, 2, 0), parseAppUpdateVersion("My Agent Phone Android 0.2.0-dev"))
        assertNull(parseAppUpdateVersion("agenthub-legacy-preview"))
    }

    @Test fun updaterScansPastOlderReleaseAndChoosesHighestCompatibleVersion() {
        val result = selectNewestAppUpdate(
            listOf(candidate("0.1.2", 1002), candidate("0.1.3", 1003), candidate("0.1.1", 1001)),
            currentVersionName = "0.1.2",
            currentVersionCode = 1002,
        )
        assertEquals("0.1.3", result?.versionName)
        assertEquals(1003, result?.versionCode)
    }

    @Test fun updaterUsesBuildNumberForSameSemanticVersion() {
        val result = selectNewestAppUpdate(
            listOf(candidate("0.2.0", 2001), candidate("0.2.0", 2003)),
            currentVersionName = "0.2.0",
            currentVersionCode = 2002,
        )
        assertEquals(2003, result?.versionCode)
    }
}
