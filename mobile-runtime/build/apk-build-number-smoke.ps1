#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'build-android.ps1')

$state = Join-Path ([IO.Path]::GetTempPath()) ('azcode-build-number-' + [guid]::NewGuid())
try {
    $recordBuild = { param($versionName, $buildNumber) "$versionName/$buildNumber" }
    $first = Invoke-AzCodeNumberedBuild '1.0.0' $state $recordBuild
    $second = Invoke-AzCodeNumberedBuild '1.0.0' $state $recordBuild
    if ($first -ne '1.0.0/1000001' -or $second -ne '1.0.0/1000002') {
        throw '同名版本没有递增'
    }

    try {
        Invoke-AzCodeNumberedBuild '1.0.0' $state { throw 'fixture-build-failed' }
        throw '模拟失败被吞掉'
    } catch {
        if ($_.Exception.Message -ne 'fixture-build-failed') { throw }
    }
    $retry = Invoke-AzCodeNumberedBuild '1.0.0' $state $recordBuild
    if ($retry -ne '1.0.0/1000004') { throw '失败构建号被复用' }

    $lock = [IO.File]::Open((Join-Path $state 'build.lock'), 'Open', 'ReadWrite', 'None')
    try {
        try {
            Invoke-AzCodeNumberedBuild '1.0.0' $state $recordBuild
            throw '并行调用没有被拦截'
        } catch {
            if ($_.Exception.Message -notlike '无法取得 aZCode 构建锁*') { throw }
        }
    } finally {
        $lock.Dispose()
    }
    $newVersion = Invoke-AzCodeNumberedBuild '1.1.0' $state $recordBuild
    if ($newVersion -ne '1.1.0/1001001') { throw '构建号未超过旧编码规则的上界' }
    Write-Output 'apk-build-number-smoke: PASS'
} finally {
    [IO.File]::Delete((Join-Path $state 'version-code.txt'))
    [IO.File]::Delete((Join-Path $state 'build.lock'))
    if ([IO.Directory]::Exists($state)) { [IO.Directory]::Delete($state) }
}
