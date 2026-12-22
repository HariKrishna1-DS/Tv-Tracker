# Run only the installed Windows OCR engine. No files, browser or network.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1' } |
    Select-Object -First 1
$asAction = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } |
    Select-Object -First 1
function Wait-SearchFixOperation($operation, [Type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if (!$engine) { throw 'English OCR unavailable' }
$inputData = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$pdfStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$writer = [Windows.Storage.Streams.DataWriter]::new($pdfStream)
$writer.WriteBytes([Convert]::FromBase64String($inputData.pdf))
$null = Wait-SearchFixOperation ($writer.StoreAsync()) ([uint32])
$null = $writer.DetachStream()
$pdfStream.Seek(0)
$pdf = Wait-SearchFixOperation ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($pdfStream)) ([Windows.Data.Pdf.PdfDocument])
$output = @{}
foreach ($index in $inputData.pages) {
    $page = $pdf.GetPage($index - 1)
    $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $bitmap = $null
    try {
        $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
        $scale = 2200.0 / [Math]::Max([double]$page.Size.Width,[double]$page.Size.Height)
        $options.DestinationWidth = [uint32]($scale * $page.Size.Width)
        $options.DestinationHeight = [uint32]($scale * $page.Size.Height)
        $action = $page.RenderToStreamAsync($stream,$options)
        $null = $asAction.Invoke($null,@($action)).GetAwaiter().GetResult()
        $stream.Seek(0)
        $decoder = Wait-SearchFixOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-SearchFixOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-SearchFixOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $output[[string]$index] = $result.Text
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        $stream.Dispose()
        $page.Dispose()
    }
}
$pdfStream.Dispose()
[Console]::Write((ConvertTo-Json -Compress -InputObject $output))
