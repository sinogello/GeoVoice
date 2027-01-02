import java.util.Properties

plugins {
    id("com.android.application")
}

// The key of the APK that is published. Only whoever publishes it has these files. Everybody else gets one with the debug key of their own computer. It works the
// same, but Android takes neither for an update of the other.
val signing = rootProject.file("call-bridge/private/signing.properties").takeIf { it.exists() }?.let { file ->
    Properties().apply { file.inputStream().use(::load) }
}

android {
    namespace = "dev.smsrelay" // only the name of the code
    compileSdk = 36

    defaultConfig {
        // Never another one again: for Android that would be another app, and everybody would have to set it up anew.
        applicationId = "sinogello.geovoice"
        minSdk = 31
        // Never 37: from then on Android 17 keeps every SMS with a code from this app, for Telegram as well as for the server.
        targetSdk = 36
        versionCode = providers.gradleProperty("app.versionCode").get().toInt()
        versionName = providers.gradleProperty("app.versionName").get()
        ndk { abiFilters += "arm64-v8a" }
    }

    buildFeatures {
        buildConfig = true
        aidl = true
    }

    signingConfigs {
        if (signing != null) create("published") {
            storeFile = rootProject.file("call-bridge/private/${signing.getProperty("storeFile")}")
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("storePassword") // in a file of this kind there is only one
        }
    }

    buildTypes {
        debug {
            // Can be installed next to the real app. It neither gets nor sends real SMS, see src/debug.
            applicationIdSuffix = ".debug"
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("published") ?: signingConfigs.getByName("debug")
        }
    }

    // The call program loads WebRTC straight out of the APK, so it has to be stored uncompressed.
    packaging { jniLibs { useLegacyPackaging = false } }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

/** The licences have to go along with the APK. The app shows them: NoticesActivity. */
abstract class Notices : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val texts: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val folder: DirectoryProperty

    @TaskAction
    fun copy() = texts.forEach { it.copyTo(folder.file(it.name).get().asFile, overwrite = true) }
}

val notices = tasks.register<Notices>("notices") {
    texts.from(rootProject.file("LICENSE"), rootProject.file("THIRD-PARTY.txt"))
}
androidComponents.onVariants { it.sources.assets?.addGeneratedSourceDirectory(notices, Notices::folder) }

dependencies {
    implementation(project(":callbridge"))
    implementation("androidx.work:work-runtime:2.11.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.xerial:sqlite-jdbc:3.47.1.0")
}
