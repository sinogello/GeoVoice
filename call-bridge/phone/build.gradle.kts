// The call program. It is a part of the app, see ../../app, but never runs in its process.
plugins {
    id("com.android.library")
}

android {
    namespace = "dev.callbridge"
    compileSdk = 36

    defaultConfig {
        minSdk = 31
        buildConfigField("String", "VERSION_NAME", "\"${providers.gradleProperty("app.versionName").get()}\"")
    }

    buildFeatures {
        buildConfig = true
        aidl = true
    }

    // SimulationTest plays as many random cases as SEEDS says. Gradle has to know, or it takes an older result for this one.
    testOptions { unitTests.all { it.inputs.property("seeds", System.getenv("SEEDS") ?: "") } }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("io.github.webrtc-sdk:android:150.7871.10")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
