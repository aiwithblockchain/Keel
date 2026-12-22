import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

// Same condition as the root buildscript classpath: only a machine that
// placed a real app/google-services.json (git-ignored) loads the plugin.
if (file("google-services.json").isFile) {
    apply(plugin = "com.google.gms.google-services")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Release signing material lives outside the repository. KEEL_SIGNING_PROPERTIES
// points at the properties file; the default is the standard developer path.
val releaseSigningPropertiesFile = file(
    providers.environmentVariable("KEEL_SIGNING_PROPERTIES").orNull
        ?: "${System.getProperty("user.home")}/.keel/android-signing/keystore.properties",
)
val releaseSigningProperties = Properties().apply {
    if (releaseSigningPropertiesFile.isFile) {
        releaseSigningPropertiesFile.inputStream().use { load(it) }
    }
}
val releaseSigningKeys = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
val releaseSigningComplete = releaseSigningPropertiesFile.isFile && releaseSigningKeys.all {
    !releaseSigningProperties.getProperty(it).isNullOrBlank()
}
if (gradle.startParameter.taskNames.any { it.contains("Release") } && !releaseSigningComplete) {
    throw GradleException(
        "Release signing is not configured: ${releaseSigningPropertiesFile} is missing or " +
            "incomplete (needs keys ${releaseSigningKeys.joinToString(", ")}). Set " +
            "KEEL_SIGNING_PROPERTIES to the keystore.properties path, or skip release builds.",
    )
}

android {
    compileSdk = 37
    namespace = "com.huaxia.keel"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.huaxia.keel"
        minSdk = 30
        targetSdk = 36
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            if (releaseSigningComplete) {
                storeFile = file(releaseSigningProperties.getProperty("storeFile"))
                storePassword = releaseSigningProperties.getProperty("storePassword")
                keyAlias = releaseSigningProperties.getProperty("keyAlias")
                keyPassword = releaseSigningProperties.getProperty("keyPassword")
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.getByName("release")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    // Periodic cache cleanup (S7 §6.1): Doze-aware scheduling that survives
    // process death; the worker itself does not touch the vault.
    implementation("androidx.work:work-runtime:2.10.0")
    // Android push is FCM-only on GMS devices (docs/tech/android-gms-scope.md).
    // This is the only direct Firebase/GMS declaration; check-android.sh
    // allowlists the exact resolved transitive closure and rejects extras.
    implementation("com.google.firebase:firebase-messaging:26.0.3") {
        // FCM's POM pulls the optional Analytics connector; push-only builds
        // must not ship measurement/analytics artifacts (guard allowlist enforces).
        exclude(group = "com.google.firebase", module = "firebase-measurement-connector")
    }
    // QR scanning stays fully on-device: CameraX captures, ZXing decodes.
    // Scanner code must stay GMS-free (no ML Kit / play-services reference);
    // the separate FCM closure is exact-allowlisted by check-android.sh.
    implementation("com.google.zxing:core:3.5.4")
    implementation("androidx.camera:camera-core:1.7.0")
    implementation("androidx.camera:camera-camera2:1.7.0")
    implementation("androidx.camera:camera-lifecycle:1.7.0")
    implementation("androidx.camera:camera-view:1.7.0")
    // Runtime component of rustls-platform-verifier; version comes from the
    // resolution rule in the root build script (Cargo.lock).
    implementation("org.rustls:rustls-platform-verifier")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
