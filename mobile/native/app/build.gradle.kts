plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

val webShell = providers.gradleProperty("webShell").orNull == "true"

android {
    namespace = "com.learngraph.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.learngraph.mobile"
        minSdk = 23
        targetSdk = 35
        // Camera WebShell releases increment both values independently of the desktop VERSION.
        versionCode = if (webShell) 45 else 38
        versionName = if (webShell) "0.16.7" else "0.18.5"
        buildConfigField("boolean", "WEB_SHELL", webShell.toString())
    }

    buildTypes {
        getByName("debug") {
            applicationIdSuffix = providers.gradleProperty("validationApplicationIdSuffix").orNull
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        create("compact") {
            initWith(getByName("release"))
            // Installable local build; production releases must use their own signing key.
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += listOf("release")
        }
    }
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64", "x86")
            isUniversalApk = true
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    if (webShell) {
        androidResources.ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!*~:renderer"
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.navigation:navigation-compose:2.8.5")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.fragment:fragment-ktx:1.8.5")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:okhttp-sse:4.12.0")
    implementation("androidx.datastore:datastore-preferences:1.1.1")

    // v0.11.0：扫码连接（CameraX + ML Kit 条码）、生物识别解锁
    implementation("androidx.camera:camera-core:1.3.4")
    implementation("androidx.camera:camera-camera2:1.3.4")
    implementation("androidx.camera:camera-lifecycle:1.3.4")
    implementation("androidx.camera:camera-view:1.3.4")
    implementation("com.google.mlkit:barcode-scanning:17.2.0")
    implementation("androidx.biometric:biometric:1.1.0")

    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
}

val verifySharedRendererAssets by tasks.registering {
    doLast {
        if (webShell) return@doLast
        val renderer = file("src/main/assets/renderer")
        check(renderer.resolve("native-renderer.html").isFile && renderer.resolve("native-app.html").isFile && renderer.resolve("manifest-native.json").isFile) {
            "Build the shared renderer first: node mobile/scripts/build-native-renderer.mjs (install frontend dependencies with npm ci)."
        }
    }
}
tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("Assets")) dependsOn(verifySharedRendererAssets)
}
