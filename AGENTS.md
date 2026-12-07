# 构建与安装包

- 每次为用户构建 Android 安装包之前，先询问用户本次版本号；若用户已在本次请求中明确给出版本号，则直接使用该版本，无需重复询问。不能自行沿用上一次版本。
- 本地交付用 PowerShell 7 执行 `mobile-runtime/build/build-android.ps1 -Version <用户指定的版本>`。脚本为每次出包预留比本机历史更大的 Android `versionCode`，同一版本重打也递增，并显式传入 `-PappVersion` 和 `-PappBuildNumber`。构建成功后自动将 APK 复制到用户的下载文件夹，验证复制成功，再清理该文件夹中本应用的旧版本 APK；不得清理其他应用或用户文件。
- 持续集成可用固定测试版本构建，且不得清理运行机器的下载文件夹。
