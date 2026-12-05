$out = 'C:\Users\ayaya\AppData\Local\Temp\fw3.txt'
$log = @()
try {
  Restart-Service iphlpsvc -Force
  Start-Sleep -Seconds 2
  $log += 'IPHLPSVC: ' + (Get-Service iphlpsvc).Status
} catch { $log += 'IPHLPSVC_ERR: ' + $_.Exception.Message }
Start-Sleep -Seconds 1
try {
  $c = Get-NetTCPConnection -LocalPort 8765 -ErrorAction Stop | Select-Object LocalAddress,State
  $log += 'LISTENERS: ' + ($c | Out-String)
} catch { $log += 'NO_LISTENER' }
$log | Set-Content -Path $out -Encoding UTF8
