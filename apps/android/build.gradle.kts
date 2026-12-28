import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val androidVersionProperties = Properties().apply {
    rootProject.file("apps/android/version.properties").inputStream().use { input ->
        load(input.reader(Charsets.UTF_8))
    }
}
// Opt-in separate install identity for acceptance, preserving DEV/release data.
val acceptanceBuild = providers.gradleProperty("agentHubAcceptance").map {
    require(it == "true" || it == "false") { "agentHubAcceptance must be true or false" }
    it.toBoolean()
}.getOrElse(false)
val acceptanceScenario = providers.gradleProperty("agentHubAcceptanceScenario").getOrElse("default")
// Explicit in-place update for the user's earlier Agent Hub DEV installation.
val legacyUpdate = providers.gradleProperty("agentHubLegacyUpdate").map {
    require(it == "true" || it == "false") { "agentHubLegacyUpdate must be true or false" }
    it.toBoolean()
}.getOrElse(false)
val appVersionName = requireNotNull(androidVersionProperties.getProperty(if (legacyUpdate) "legacyVersionName" else "versionName")) {
    "apps/android/version.properties must define versionName"
}
val appVersionParts = appVersionName.split('.').map { it.toIntOrNull() }
require(appVersionParts.size == 3 && appVersionParts.all { it != null }) {
    "Android versionName must use MAJOR.MINOR.PATCH, for example 0.1.1"
}
val (appVersionMajor, appVersionMinor, appVersionPatch) = appVersionParts.map { it!! }
require(appVersionMinor in 0..999 && appVersionPatch in 0..999) {
    "Android versionName MINOR and PATCH must be below 1000"
}
val appVersionCodeLong = appVersionMajor * 1_000_000L + appVersionMinor * 1_000L + appVersionPatch
require(appVersionCodeLong in 1..Int.MAX_VALUE.toLong()) {
    "Android versionName produces an invalid versionCode"
}
val appVersionCode = appVersionCodeLong.toInt()

require(acceptanceScenario in setOf("default", "document-cold", "photo-cold", "camera-cold")) { "Unknown acceptance scenario" }
require(acceptanceScenario == "default" || acceptanceBuild) { "Cold selection scope requires an acceptance build" }
require(!legacyUpdate || !acceptanceBuild) { "Legacy updates cannot use the separate acceptance identity" }
if (legacyUpdate) {
    layout.buildDirectory.set(rootProject.layout.projectDirectory.dir(".build/native/android-agenthub-legacy"))
} else if (acceptanceScenario != "default") {
    layout.buildDirectory.set(rootProject.layout.projectDirectory.dir(".build/native/android-${acceptanceScenario}"))
}

android {
    namespace = "com.agenthub.android"
    compileSdk = 37
    defaultConfig {
        applicationId = if (legacyUpdate) "com.easyai.agenthub.android" else "com.codexmobile.personal"
        minSdk = 26
        targetSdk = 37
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("boolean", "LEGACY_AGENT_HUB_UPDATE", legacyUpdate.toString())
        resValue("string", "app_display_name", "My Agent Phone")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    buildTypes {
        debug {
            applicationIdSuffix = when (acceptanceScenario) {
                "document-cold" -> ".acceptance.documents"
                "photo-cold" -> ".acceptance.photos"
                "camera-cold" -> ".acceptance.cameras"
                else -> if (acceptanceBuild) ".acceptance" else ".debug"
            }
            versionNameSuffix = if (acceptanceScenario != "default") "-${acceptanceScenario}-acceptance" else if (acceptanceBuild) "-acceptance" else "-dev"
        }
        release { isMinifyEnabled = false }
    }
    val releaseStoreFile = providers.gradleProperty("codexReleaseStoreFile")
        .orElse(providers.environmentVariable("CODEX_RELEASE_STORE_FILE"))
    val releaseStorePassword = providers.gradleProperty("codexReleaseStorePassword")
        .orElse(providers.environmentVariable("CODEX_RELEASE_STORE_PASSWORD"))
    val releaseKeyAlias = providers.gradleProperty("codexReleaseKeyAlias")
        .orElse(providers.environmentVariable("CODEX_RELEASE_KEY_ALIAS"))
    val releaseKeyPassword = providers.gradleProperty("codexReleaseKeyPassword")
        .orElse(providers.environmentVariable("CODEX_RELEASE_KEY_PASSWORD"))
    if (releaseStoreFile.isPresent && releaseStorePassword.isPresent &&
        releaseKeyAlias.isPresent && releaseKeyPassword.isPresent
    ) {
        signingConfigs {
            create("codexRelease") {
                storeFile = file(releaseStoreFile.get())
                storePassword = releaseStorePassword.get()
                keyAlias = releaseKeyAlias.get()
                keyPassword = releaseKeyPassword.get()
            }
        }
        buildTypes.getByName("release").signingConfig = signingConfigs.getByName("codexRelease")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true; buildConfig = true; resValues = true }
    testOptions { animationsDisabled = true }
    sourceSets.getByName("androidTest").assets.srcDir(rootProject.file("packages/protocol/fixtures/mobile"))
}

// A compatibility update is always DEV-signed, never a personal release build.
androidComponents {
    beforeVariants(selector().withBuildType("release")) { variant ->
        if (legacyUpdate) variant.enable = false
    }
}

val debugApkFlavor = if (acceptanceBuild) "acceptance" else "dev"
tasks.register<Copy>("exportVersionedDebugApk") {
    dependsOn("assembleDebug")
    val apk = layout.buildDirectory.file("outputs/apk/debug/android-debug.apk")
    from(apk)
    into(layout.buildDirectory.dir("outputs/versioned"))
    rename { _ -> "${if (legacyUpdate) "AgentHub" else "MyAgentPhone"}-Android-$appVersionName-$debugApkFlavor-code$appVersionCode.apk" }
    doFirst {
        require(apk.get().asFile.isFile) { "Debug APK was not created at ${apk.get().asFile}" }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    // JVM contract tests run outside Android's framework-provided org.json.
    testImplementation("org.json:json:20250517")
    implementation(project(":mobile-core"))
    implementation(platform("androidx.compose:compose-bom:2026.09.00"))
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    // CommonMark AST renders through native Compose; no HTML/WebView execution.
    implementation("org.commonmark:commonmark:0.30.0")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.30.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.30.0")
    implementation("androidx.exifinterface:exifinterface:1.4.2")
    implementation("androidx.camera:camera-camera2:1.6.0")
    implementation("androidx.camera:camera-lifecycle:1.6.0")
    implementation("androidx.camera:camera-view:1.6.0")
    implementation("com.google.zxing:core:3.5.4")
    // File-only offline ASR. Explicit Android AARs avoid desktop JNA and old 4KB 64-bit natives.
    implementation("com.alphacephei:vosk-android:0.3.75@aar") { isTransitive = false }
    implementation("net.java.dev.jna:jna:5.18.1@aar") { isTransitive = false }
    // Platform transports and API26-compatible X25519; domain rules remain in KMP.
    implementation("com.squareup.okhttp3:okhttp:5.5.0")
    implementation("org.bouncycastle:bcprov-jdk15to18:1.86")
    androidTestImplementation(platform("androidx.compose:compose-bom:2026.09.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    // Compile against the App's shipped public API without packaging another verifier or initializer.
    androidTestCompileOnly("androidx.profileinstaller:profileinstaller:1.4.0") { isTransitive = false }
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
