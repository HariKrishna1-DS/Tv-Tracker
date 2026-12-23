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
$inputData = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if (!$engine -and !$inputData.visual) { throw 'English OCR unavailable' }
if ($inputData.maxEdge -eq 3100) { Add-Type -AssemblyName System.Drawing }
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
    $padded = $null
    $bitmap = $null
    $detail = $null
    try {
        $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
        $edge = if ($inputData.maxEdge -eq 3100) { 3100.0 } else { 2200.0 }
        $width = [double]$page.Size.Width
        $height = [double]$page.Size.Height
        if ($inputData.visual.box) {
            # Gemini's normalized bounding box is a location hint only. Include
            # surrounding context, and always send the original page as well.
            $box = $inputData.visual.box
            $top = [Math]::Max(0.0, [double]$box[0]-70)
            $left = [Math]::Max(0.0, [double]$box[1]-70)
            $bottom = [Math]::Min(1000.0, [double]$box[2]+70)
            $right = [Math]::Min(1000.0, [double]$box[3]+70)
            $x = $width*$left/1000
            $y = $height*$top/1000
            $width *= ($right-$left)/1000
            $height *= ($bottom-$top)/1000
            $options.SourceRect = [Windows.Foundation.Rect]::new($x,$y,$width,$height)
        }
        $scale = $edge / [Math]::Max($width,$height)
        $options.DestinationWidth = [uint32]($scale * $width)
        $options.DestinationHeight = [uint32]($scale * $height)
        $action = $page.RenderToStreamAsync($stream,$options)
        $null = $asAction.Invoke($null,@($action)).GetAwaiter().GetResult()
        $stream.Seek(0)
        $imageStream = $stream
        if ($edge -eq 3100) {
            # Edge text can be missed when a scan is tightly cropped. Add a
            # white border in memory on the second pass only.
            $reader = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
            $image = $canvas = $graphics = $outputStream = $null
            try {
                $image = [System.Drawing.Image]::FromStream($reader)
                $canvas = [System.Drawing.Bitmap]::new(($image.Width+96),($image.Height+96))
                $graphics = [System.Drawing.Graphics]::FromImage($canvas)
                $graphics.Clear([System.Drawing.Color]::White)
                $graphics.DrawImageUnscaled($image,48,48)
                if ($inputData.visual) {
                    $jpeg = [System.IO.MemoryStream]::new()
                    try {
                        $canvas.Save($jpeg,[System.Drawing.Imaging.ImageFormat]::Jpeg)
                        $detail = [Convert]::ToBase64String($jpeg.ToArray())
                    } finally { $jpeg.Dispose() }
                }
                $padded = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
                $outputStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($padded)
                $canvas.Save($outputStream,[System.Drawing.Imaging.ImageFormat]::Png)
                $outputStream.Flush()
                $padded.Seek(0)
                $imageStream = $padded
            } finally {
                if ($graphics) { $graphics.Dispose() }
                if ($canvas) { $canvas.Dispose() }
                if ($image) { $image.Dispose() }
                $reader.Dispose()
            }
        }
        $decoder = Wait-SearchFixOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($imageStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-SearchFixOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-SearchFixOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $output[[string]$index] = if ($inputData.visual) { @{image=$detail; text=$result.Text} } else { $result.Text }
    } catch {
        # A damaged page must not discard the results from other pages.
        $output[[string]$index] = if ($inputData.visual) { @{image=$detail; text=''} } else { '' }
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        if ($padded) {
            if ($outputStream) { $outputStream.Dispose() }
            $padded.Dispose()
        }
        $stream.Dispose()
        $page.Dispose()
    }
}
$pdfStream.Dispose()
[Console]::Write((ConvertTo-Json -Compress -InputObject $output))
