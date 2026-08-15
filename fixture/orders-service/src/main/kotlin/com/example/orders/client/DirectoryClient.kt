package com.example.orders.client

import java.util.UUID
import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestParam

/**
 * Customer lookup. Declarative client: the interface *is* the list of calls.
 */
@FeignClient(name = "directory", url = "\${directory.base-url}")
interface DirectoryClient {

    @GetMapping("/api/customers/{customerId}")
    fun findCustomer(@PathVariable customerId: UUID): CustomerResponse

    @PostMapping("/api/customers/search")
    fun searchCustomers(@RequestBody request: CustomerSearchRequest): CustomerSearchResponse

    @GetMapping("/api/customers/{customerId}/addresses")
    fun addresses(
        @PathVariable customerId: UUID,
        @RequestParam(required = false) kind: String?,
    ): List<AddressResponse>
}

data class CustomerSearchRequest(
    val lastName: String?,
    val firstName: String?,
    val city: String?,
)

data class CustomerSearchResponse(
    val matches: List<CustomerResponse>,
)

data class CustomerResponse(
    val customerId: UUID,
    val firstName: String,
    val lastName: String,
    val city: String,
    val tier: CustomerTier,
)

enum class CustomerTier { STANDARD, GOLD, PLATINUM }

data class AddressResponse(
    val addressId: UUID,
    val street: String,
    val postalCode: String,
    val city: String,
    val country: String,
)
