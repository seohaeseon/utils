import java.util.Properties

plugins { id("com.android.application") }

// 버전: pdf-editor/VERSION (예: 1.2.3 → versionCode 10203)
val appVersion = rootProject.file("../VERSION").readText().trim()
val (vMaj, vMin, vPat) = appVersion.split(".").map { it.toInt() }

// 서명: CI 비밀값(환경 변수) 또는 android/keystore.properties (저장소에 커밋 금지)
val ksProps = Properties().apply {
    val f = rootProject.file("keystore.properties"); if (f.exists()) f.inputStream().use { load(it) }
}
fun sig(key: String, env: String): String? = System.getenv(env) ?: ksProps.getProperty(key)

android {
    namespace = "app.offlinepdf.editor"
    compileSdk = 36
    defaultConfig {
        applicationId = "app.offlinepdf.editor"
        minSdk = 26
        targetSdk = 36
        versionCode = vMaj * 10000 + vMin * 100 + vPat
        versionName = appVersion
    }
    signingConfigs {
        create("release") {
            val store = sig("storeFile", "ANDROID_KEYSTORE_FILE")
            if (store != null) {
                storeFile = file(store)
                storePassword = sig("storePassword", "ANDROID_KEYSTORE_PASSWORD")
                keyAlias = sig("keyAlias", "ANDROID_KEY_ALIAS")
                keyPassword = sig("keyPassword", "ANDROID_KEY_PASSWORD")
                enableV1Signing = false
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (sig("storeFile", "ANDROID_KEYSTORE_FILE") != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { buildConfig = true }
    lint { abortOnError = true; checkReleaseBuilds = true; disable += "IconMissingDensityFolder" }
    packaging { resources { excludes += "/META-INF/*" } }
    dependenciesInfo { includeInApk = false; includeInBundle = false }
}

// 웹 앱(단일 HTML)을 APK assets 로 포함
val copyWeb by tasks.registering(Copy::class) {
    from(rootProject.file("../dist/pdf-editor.html")) { rename { "index.html" } }
    into(layout.buildDirectory.dir("generated/webassets/www"))
}
android.sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/webassets"))
tasks.named("preBuild") { dependsOn(copyWeb) }
