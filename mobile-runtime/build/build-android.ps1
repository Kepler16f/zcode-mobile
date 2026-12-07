#Requires -Version 7.0
param(
    [string] $Version,
    [switch] $Offline
)

function Invoke-AzCodeNumberedBuild {
    param(
        [Parameter(Mandatory)] [string] $VersionName,
        [Parameter(Mandatory)] [string] $StateDirectory,
        [Parameter(Mandatory)] [scriptblock] $Build
    )

    if ($VersionName -cnotmatch '^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})(?:[_-][A-Za-z0-9][A-Za-z0-9._-]*)?\z') {
        throw '版本号必须是三段数字，可附加 _dev1 等后缀'
    }
    $legacyVersionCode = [int]$Matches[1] * 1000000 + [int]$Matches[2] * 1000 + [int]$Matches[3]

    [void][IO.Directory]::CreateDirectory($StateDirectory)
    $lockPath = Join-Path $StateDirectory 'build.lock'
    try {
        $buildLock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw "无法取得 aZCode 构建锁。请检查是否已有本地打包正在运行。$($_.Exception.Message)"
    }

    try {
        $counterPath = Join-Path $StateDirectory 'version-code.txt'
        $lastBuildNumber = 1000000 # 已发布 1.0.0 的 versionCode
        if ([IO.File]::Exists($counterPath)) {
            $recorded = [IO.File]::ReadAllText($counterPath).Trim()
            $savedBuildNumber = 0
            if (-not [int]::TryParse($recorded, [ref]$savedBuildNumber) -or $savedBuildNumber -lt $lastBuildNumber) {
                throw "构建号记录无效：$counterPath"
            }
            $lastBuildNumber = $savedBuildNumber
        }
        $nextBuildNumber = [Math]::Max($lastBuildNumber, $legacyVersionCode) + 1L
        if ($nextBuildNumber -gt 2100000000) { throw '构建号已超过允许范围' }
        # 先原子写入预留值，再运行打包。失败或重试时也不回收号码。
        $temporaryCounter = Join-Path $StateDirectory "version-code.$PID.tmp"
        [IO.File]::WriteAllText($temporaryCounter, [string]$nextBuildNumber)
        [IO.File]::Move($temporaryCounter, $counterPath, $true)
        & $Build $VersionName ([int]$nextBuildNumber)
    } finally {
        $buildLock.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    $project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../android-app')).Path
    $state = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'aZCode/AndroidBuild'
    Invoke-AzCodeNumberedBuild -VersionName $Version -StateDirectory $state -Build {
        param([string] $VersionName, [int] $BuildNumber)
        Write-Host "aZCode $VersionName（Android 构建号 $BuildNumber）"
        $gradleArguments = @(':app:assembleRelease', "-PappVersion=$VersionName", "-PappBuildNumber=$BuildNumber", '--console=plain')
        if ($Offline) { $gradleArguments += '--offline' }
        Push-Location -LiteralPath $project
        try {
            & .\gradlew.bat @gradleArguments
            if ($LASTEXITCODE -ne 0) { throw "Gradle 构建失败（退出码 $LASTEXITCODE）" }
        } finally {
            Pop-Location
        }
    }
}
