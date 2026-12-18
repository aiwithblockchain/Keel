buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.2")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
        // FCM configuration is opt-in per build machine: without a real
        // app/google-services.json the plugin is neither loaded nor needed.
        if (file("app/google-services.json").isFile) {
            classpath("com.google.gms:google-services:4.6.0")
        }
    }
}

// rustls-platform-verifier needs its Android runtime component (an AAR) on the
// classpath, at exactly the version of the `rustls-platform-verifier-android`
// crate in Cargo.lock. The AAR version is read from the lockfile on
// configuration and applied to the version-less dependency below.
abstract class RustlsVerifierVersion : ValueSource<String, RustlsVerifierVersion.Params> {
    interface Params : ValueSourceParameters {
        val lockFile: RegularFileProperty
    }

    override fun obtain(): String {
        val crate = "rustls-platform-verifier-android"
        val lock = parameters.lockFile.get().asFile
        val lines = lock.readLines()
        val nameIndex = lines.indexOfFirst { it.trim() == "name = \"$crate\"" }
        val version = if (nameIndex < 0) {
            null
        } else {
            lines.drop(nameIndex + 1)
                .firstOrNull { it.trimStart().startsWith("version = ") }
                ?.substringAfter('"', "")
                ?.substringBefore('"')
        }
        return version ?: throw GradleException("$crate not found in $lock")
    }
}

val rustlsVerifierVersion = providers.of(RustlsVerifierVersion::class.java) {
    parameters.lockFile.set(layout.projectDirectory.file("../../Cargo.lock"))
}

// The AAR is vendored under `rustls-maven/` (with its sha1 files) because
// raw.githubusercontent.com is unreachable from this network. The upstream
// archive stays as a fallback for versions not vendored here, pinned to the
// commit the vendored copy came from (never a moving branch).
val rustlsLocalRepo = rootProject.layout.projectDirectory.dir("rustls-maven").asFile.toURI()

allprojects {
    repositories {
        maven(url = rustlsLocalRepo)
        google()
        mavenCentral()
        maven(
            url = uri(
                "https://github.com/rustls/rustls-platform-verifier/raw/1aa691352a5e0c215210dfc9a3c2f2078639dc91/android-release-support/maven/"
            )
        )
    }
    configurations.configureEach {
        resolutionStrategy.eachDependency {
            if (requested.group == "org.rustls" &&
                requested.name == "rustls-platform-verifier"
            ) {
                useVersion(rustlsVerifierVersion.get())
                because("native component must match rustls-platform-verifier-android in Cargo.lock")
            }
        }
    }
}

tasks.register("clean").configure {
    delete("build")
}

